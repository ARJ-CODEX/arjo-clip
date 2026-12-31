'use strict';
/* ARJO Clip core logic — pure, no DOM/Electron. UMD for renderer + node:test. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ClipCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const SCHEMA = 1;
  const CATEGORIES = ['all', 'text', 'url', 'email', 'code', 'number', 'color', 'path', 'image', 'snippet'];
  const CUSTOM_CATEGORIES = ['work', 'personal', 'important', 'later'];
  const ALL_CATEGORIES = CATEGORIES.concat(CUSTOM_CATEGORIES);
  const LIMITS = {
    maxItemsMin: 10, maxItemsMax: 2000, maxItemsDefault: 300,
    pollMin: 250, pollMax: 10000, pollDefault: 800,
    maxTextMin: 1000, maxTextMax: 500000, maxTextDefault: 100000,
    maxImageBytes: 4 * 1024 * 1024,
    maxSnippets: 500, maxSnippetText: 100000, maxTitle: 120,
    /* Import cap must exceed the history size budget below, or the app's own
       export could not be re-imported. It applies ONLY to user-chosen import
       files, never to the app's own state file (see src/storage.js). */
    maxImportBytes: 192 * 1024 * 1024, maxImportItems: 5000,
    /* Total estimated serialized size of items+snippets. Oldest unpinned
       items are evicted past this so the state file, IPC state sends and
       exports stay loadable instead of growing without bound. Pinned items
       and snippets are never evicted by size, so they may exceed it. */
    maxHistoryBytes: 128 * 1024 * 1024,
  };

  function clampInt(v, min, max, dflt) {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
  }
  function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function cleanString(v, max) {
    if (typeof v !== 'string') return '';
    // Strip NUL/control except tab/newline/CR (clipboard text legitimately has
    // them), plus bidi-override / BOM characters that can spoof previews.
    let out = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').slice(0, max);
    // Truncation must not leave a lone high surrogate at the end.
    if (out.length && out.charCodeAt(out.length - 1) >= 0xD800 && out.charCodeAt(out.length - 1) <= 0xDBFF) out = out.slice(0, -1);
    return out;
  }
  function clampTimestamp(v, now) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    // A corrupt/future timestamp must not pin an item to the top forever.
    return Math.min(n, now + 60000);
  }
  function hashString(s) {
    // FNV-1a 32-bit + length; dedupe only, not security.
    let h = 0x811c9dc5;
    const str = String(s);
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return 'h' + (h >>> 0).toString(16).padStart(8, '0') + '-' + str.length;
  }
  let idCounter = 0;
  function makeId(now) {
    idCounter = (idCounter + 1) % 1000000;
    return 'i' + (Number(now) || Date.now()).toString(36) + '-' + idCounter.toString(36) + '-' +
      Math.floor(Math.random() * 0xffffff).toString(36);
  }

  function sanitizeSettings(raw) {
    const s = isPlainObject(raw) ? raw : {};
    return {
      maxItems: clampInt(s.maxItems, LIMITS.maxItemsMin, LIMITS.maxItemsMax, LIMITS.maxItemsDefault),
      pollIntervalMs: clampInt(s.pollIntervalMs, LIMITS.pollMin, LIMITS.pollMax, LIMITS.pollDefault),
      maxTextLength: clampInt(s.maxTextLength, LIMITS.maxTextMin, LIMITS.maxTextMax, LIMITS.maxTextDefault),
      paused: s.paused === true,
      dedupe: s.dedupe !== false,
      keepPinnedOnClear: s.keepPinnedOnClear !== false,
      captureImages: s.captureImages !== false,
    };
  }

  function detectCategory(text) {
    const t = String(text || '').trim();
    if (!t) return 'text';
    if (/^https?:\/\/[^\s]+$/i.test(t)) return 'url';
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return 'email';
    if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(t) || /^(?:rgb|hsl)a?\([^)]+\)$/i.test(t)) return 'color';
    if (/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/.test(t)) return 'number';
    if (/^(?:\/|~\/|\.\/|\.\.\/)[^\s]*$/.test(t) || /^[a-zA-Z]:\\[^\s]*$/.test(t)) return 'path';
    const codeHints = /(?:function\s+\w+\s*\(|=>|;\s*$|^\s*(?:const|let|var|import|export|class|def|if|for|while|return)\b|[{}]\s*$|<\/?[a-z][^>]*>)/m;
    if (t.includes('\n') && codeHints.test(t)) return 'code';
    if (/^\s*[{[]/.test(t) && /[}\]]\s*$/.test(t)) { try { JSON.parse(t); return 'code'; } catch (_) { /* not json */ } }
    return 'text';
  }

  /* preserveExisting: items already stored (state file, import backup,
     undo-restore) are NEVER retro-truncated when the user lowers
     maxTextLength — that setting limits NEW captures only. Existing text
     is bounded solely by the absolute hard cap, so lowering the setting
     cannot silently and irreversibly destroy history (pinned included). */
  function sanitizeItem(raw, settings, preserveExisting) {
    if (!isPlainObject(raw)) return null;
    const type = raw.type === 'image' ? 'image' : 'text';
    const st = settings || sanitizeSettings();
    let content = '';
    if (type === 'image') {
      if (typeof raw.content !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(raw.content)) return null;
      if (raw.content.length > LIMITS.maxImageBytes) return null;
      content = raw.content;
    } else {
      content = cleanString(raw.content, preserveExisting ? LIMITS.maxTextMax : st.maxTextLength);
      if (!content.trim()) return null;
    }
    const category = ALL_CATEGORIES.includes(raw.category) && raw.category !== 'all'
      ? raw.category : (type === 'image' ? 'image' : detectCategory(content));
    const now = Date.now();
    const created = clampTimestamp(raw.createdAt, now);
    const updated = clampTimestamp(raw.updatedAt, now);
    return {
      id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : makeId(now),
      type, content, category,
      pinned: raw.pinned === true,
      title: cleanString(raw.title, LIMITS.maxTitle),
      hash: hashString(type + '\n' + content),
      createdAt: created || now,
      updatedAt: updated || created || now,
      copies: clampInt(raw.copies, 0, 1000000, 0),
      width: type === 'image' ? clampInt(raw.width, 0, 20000, 0) : 0,
      height: type === 'image' ? clampInt(raw.height, 0, 20000, 0) : 0,
    };
  }

  function sanitizeSnippet(raw) {
    if (!isPlainObject(raw)) return null;
    const title = cleanString(raw.title, LIMITS.maxTitle).trim();
    const text = cleanString(raw.text, LIMITS.maxSnippetText);
    if (!title || !text) return null;
    const created = clampTimestamp(raw.createdAt, Date.now());
    return {
      id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : makeId(),
      title, text,
      category: CUSTOM_CATEGORIES.includes(raw.category) ? raw.category : 'personal',
      createdAt: created || Date.now(),
      uses: clampInt(raw.uses, 0, 1000000, 0),
    };
  }

  function emptyState() {
    return { schema: SCHEMA, items: [], snippets: [], settings: sanitizeSettings() };
  }

  /* Corrupt-data tolerant: any garbage in -> a valid state out. Never throws. */
  function normalizeState(raw) {
    const state = emptyState();
    if (!isPlainObject(raw)) return state;
    state.settings = sanitizeSettings(raw.settings);
    const seenIds = new Set(); const seenHash = new Set();
    if (Array.isArray(raw.items)) {
      for (const r of raw.items) {
        if (state.items.length >= LIMITS.maxImportItems) break;
        const item = sanitizeItem(r, state.settings, true); // existing: never retro-truncate
        if (!item) continue;
        if (seenIds.has(item.id)) item.id = makeId(item.createdAt);
        seenIds.add(item.id);
        if (state.settings.dedupe && seenHash.has(item.hash)) continue;
        seenHash.add(item.hash);
        state.items.push(item);
      }
    }
    if (Array.isArray(raw.snippets)) {
      const sIds = new Set();
      for (const r of raw.snippets) {
        if (state.snippets.length >= LIMITS.maxSnippets) break;
        const sn = sanitizeSnippet(r);
        if (!sn) continue;
        if (sIds.has(sn.id)) sn.id = makeId(sn.createdAt);
        sIds.add(sn.id);
        state.snippets.push(sn);
      }
    }
    state.items.sort((a, b) => b.updatedAt - a.updatedAt);
    enforceCap(state);
    return state;
  }

  /* Estimated serialized byte size. Text is counted as UTF-8/JSON-escaped
     bytes (not UTF-16 length) so non-ASCII history cannot blow past the
     budget on disk. Cached per object: item/snippet content is immutable. */
  const byteCache = new WeakMap();
  function textBytes(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += (c === 0x22 || c === 0x5C || c < 0x20) ? 2 : 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length &&
               s.charCodeAt(i + 1) >= 0xDC00 && s.charCodeAt(i + 1) <= 0xDFFF) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }
  function entryBytes(entry, mainField) {
    // Cache only the large immutable field; the short title is counted fresh
    // each time so an in-place title edit can never stale the estimate.
    let n = byteCache.get(entry);
    if (n === undefined) {
      n = 256 + (typeof entry[mainField] === 'string' ? textBytes(entry[mainField]) : 0);
      byteCache.set(entry, n);
    }
    return n + (typeof entry.title === 'string' ? textBytes(entry.title) : 0);
  }
  function estimateStateBytes(state) {
    let n = 1024;
    for (const it of state.items || []) n += entryBytes(it, 'content');
    for (const sn of state.snippets || []) n += entryBytes(sn, 'text');
    return n;
  }

  /* Evict oldest unpinned first, by item count and by total size budget.
     Pinned are never silently evicted; if pinned alone exceed a cap they
     stay (user pinned them deliberately). */
  function enforceCap(state) {
    const max = state.settings.maxItems;
    let removed = 0;
    // items are newest-first; walk from oldest.
    for (let i = state.items.length - 1; i >= 0 && state.items.length > max; i--) {
      if (!state.items[i].pinned) { state.items.splice(i, 1); removed++; }
    }
    // Cheap upper bound first (3 bytes/char worst case): the exact estimate
    // only runs when the history is anywhere near the budget.
    let upper = 1024;
    for (const it of state.items) upper += it.content.length * 3 + 512;
    for (const sn of state.snippets) upper += sn.text.length * 3 + 512;
    while (upper > LIMITS.maxHistoryBytes &&
           estimateStateBytes(state) > LIMITS.maxHistoryBytes) {
      let idx = -1;
      for (let i = state.items.length - 1; i >= 0; i--) {
        if (!state.items[i].pinned) { idx = i; break; }
      }
      if (idx < 0) break; // only pinned/snippets left: they stay
      upper -= state.items[idx].content.length * 3 + 512;
      state.items.splice(idx, 1); removed++;
    }
    return removed;
  }

  /* ---- capture gate: decides whether a polled clipboard hash is new ----
     Privacy rule: content already on the clipboard when capture (re)starts
     must NOT be captured — e.g. a password copied while paused, then resume.
     seedCaptureGate() baselines the current clipboard hash at startup and on
     every paused->resumed / capture-channel-enabling transition, so only
     content copied AFTER that moment is captured. */
  function createCaptureGate() {
    return { lastHash: '', suppressHash: '', suppressImage: null, baselinePending: false };
  }
  function seedCaptureGate(gate, currentHash) {
    gate.lastHash = currentHash || '';
    gate.suppressHash = '';
    gate.suppressImage = null;
    gate.baselinePending = false;
    return gate;
  }
  /* Seeding failed (clipboard unreadable): fail closed. Nothing is captured
     until a poll can read the clipboard and baseline it, so a password
     copied while paused cannot slip in through the error path. */
  function markBaselinePending(gate) {
    gate.baselinePending = true;
    gate.suppressHash = '';
    gate.suppressImage = null;
    return gate;
  }
  /* Returns true when this hash should be captured. Handles the copy-back
     suppress (skip our own write once, then a later genuine copy of the same
     content is captured) and the unchanged-clipboard skip. */
  function decideCapture(gate, hash) {
    if (!hash) { seedCaptureGate(gate, ''); return false; }
    if (gate.baselinePending) { seedCaptureGate(gate, hash); return false; }
    if (hash === gate.suppressHash) {
      gate.suppressHash = ''; gate.lastHash = hash; return false;
    }
    if (gate.suppressHash) gate.suppressHash = ''; // clipboard moved on
    if (hash === gate.lastHash) return false;
    gate.lastHash = hash;
    return true;
  }

  /* ---- clipboard image poll cache ----
     Polling must not re-read/resize/re-PNG-encode an unchanged clipboard
     image every interval. Main fingerprints the raw clipboard image bytes
     (cheap native hash, no decode/encode) and only materializes
     (decode + downscale + data-URL encode) when the fingerprint changes.
     This single-entry cache maps the last fingerprint to its materialized
     entry — or to an oversize marker, so an oversize image is also encoded
     at most once instead of on every poll. The gate hash for images is
     fingerprint-based, so baseline seeding needs no encode either. */
  function createImageCache() {
    return { fingerprint: '', content: null, width: 0, height: 0, oversize: false };
  }
  function lookupImageCache(cache, fingerprint) {
    if (!cache || !fingerprint || cache.fingerprint !== fingerprint) return null;
    return cache;
  }
  function storeImageCache(cache, fingerprint, entry) {
    cache.fingerprint = fingerprint || '';
    cache.content = entry && typeof entry.content === 'string' ? entry.content : null;
    cache.width = entry ? clampInt(entry.width, 0, 20000, 0) : 0;
    cache.height = entry ? clampInt(entry.height, 0, 20000, 0) : 0;
    cache.oversize = !!(entry && entry.oversize);
    return cache;
  }
  function imageGateHash(fingerprint) { return 'image-fp:' + fingerprint; }

  function addItem(state, raw, now) {
    const ts = Number(now) || Date.now();
    const item = sanitizeItem(Object.assign({}, raw, { createdAt: ts, updatedAt: ts }), state.settings);
    if (!item) return { added: false, reason: 'invalid', item: null };
    if (state.settings.dedupe) {
      let existing = state.items.find((i) => i.hash === item.hash);
      if (!existing && item.type === 'text' &&
          item.content.length === state.settings.maxTextLength) {
        // Re-copying a long text after maxTextLength was lowered captures
        // only its truncated prefix; that must not spawn a truncated
        // duplicate next to the preserved full item — move the full
        // original to the top instead.
        existing = state.items.find((i) => i.type === 'text' &&
          i.content.length > item.content.length && i.content.startsWith(item.content));
      }
      if (existing) {
        existing.updatedAt = ts;
        state.items.sort((a, b) => b.updatedAt - a.updatedAt);
        return { added: false, reason: 'duplicate', item: existing };
      }
    }
    state.items.unshift(item);
    const evicted = enforceCap(state);
    // If cap evicted the just-added item itself (all others pinned), report honestly.
    const present = state.items.includes(item);
    return { added: present, reason: present ? 'added' : 'cap-pinned', item: present ? item : null, evicted };
  }

  function findItem(state, id) { return state.items.find((i) => i.id === id) || null; }
  function togglePin(state, id) {
    const it = findItem(state, id); if (!it) return null;
    it.pinned = !it.pinned; return it;
  }
  function deleteItem(state, id) {
    const idx = state.items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    return state.items.splice(idx, 1)[0];
  }
  function restoreItem(state, item) {
    const clean = sanitizeItem(item, state.settings, true); // undo restores it whole
    if (!clean) return null;
    if (state.items.some((i) => i.id === clean.id)) return null;
    if (state.settings.dedupe && state.items.some((i) => i.hash === clean.hash)) return null;
    state.items.push(clean);
    state.items.sort((a, b) => b.updatedAt - a.updatedAt);
    enforceCap(state);
    return state.items.includes(clean) ? clean : null;
  }
  function clearHistory(state, keepPinned) {
    const keep = keepPinned === undefined ? state.settings.keepPinnedOnClear : keepPinned === true;
    const before = state.items.length;
    state.items = keep ? state.items.filter((i) => i.pinned) : [];
    return before - state.items.length;
  }
  function setCategory(state, id, category) {
    const it = findItem(state, id);
    if (!it || !ALL_CATEGORIES.includes(category) || category === 'all') return null;
    it.category = category; return it;
  }
  function markCopied(state, id, now) {
    const it = findItem(state, id); if (!it) return null;
    it.copies += 1; it.updatedAt = Number(now) || Date.now();
    state.items.sort((a, b) => b.updatedAt - a.updatedAt);
    return it;
  }

  function filterItems(items, opts) {
    const o = isPlainObject(opts) ? opts : {};
    const q = typeof o.query === 'string' ? o.query.trim().toLowerCase() : '';
    const cat = ALL_CATEGORIES.includes(o.category) ? o.category : 'all';
    let out = (Array.isArray(items) ? items : []).filter((it) => {
      if (cat !== 'all' && it.category !== cat) return false;
      if (o.pinnedOnly && !it.pinned) return false;
      if ((o.type === 'text' || o.type === 'image') && it.type !== o.type) return false;
      if (q) {
        const hay = (it.type === 'image' ? 'image ' + it.width + 'x' + it.height : it.content) +
          ' ' + (it.title || '') + ' ' + it.category;
        if (!hay.toLowerCase().includes(q)) return false;
      }
      return true;
    });
    const sort = o.sort || 'recent';
    out = out.slice();
    if (sort === 'oldest') out.sort((a, b) => a.updatedAt - b.updatedAt);
    else if (sort === 'largest') out.sort((a, b) => b.content.length - a.content.length);
    else if (sort === 'alpha') out.sort((a, b) => a.content.localeCompare(b.content));
    else if (sort === 'pinned') out.sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
    else out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  function upsertSnippet(state, raw) {
    const sn = sanitizeSnippet(raw);
    if (!sn) return { ok: false, reason: 'invalid' };
    const idx = state.snippets.findIndex((s) => s.id === sn.id);
    if (idx >= 0) { sn.uses = state.snippets[idx].uses; sn.createdAt = state.snippets[idx].createdAt; state.snippets[idx] = sn; }
    else {
      if (state.snippets.length >= LIMITS.maxSnippets) return { ok: false, reason: 'cap' };
      state.snippets.unshift(sn);
    }
    return { ok: true, snippet: sn };
  }
  function deleteSnippet(state, id) {
    const idx = state.snippets.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    return state.snippets.splice(idx, 1)[0];
  }
  function expandSnippet(text, vars, now) {
    const d = new Date(Number(now) || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    const map = {
      date: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()),
      time: pad(d.getHours()) + ':' + pad(d.getMinutes()),
      datetime: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()),
      clipboard: isPlainObject(vars) && typeof vars.clipboard === 'string' ? vars.clipboard : '',
    };
    return String(text || '').replace(/\{\{\s*(date|time|datetime|clipboard)\s*\}\}/g, (_, k) => map[k]);
  }

  /* ---- formatting transforms: each returns {ok, value, error} ---- */
  function ok(v) { return { ok: true, value: v, error: '' }; }
  function fail(e) { return { ok: false, value: '', error: e }; }
  function wordsOf(s) { return String(s).toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean); }
  const TRANSFORMS = {
    trim: (s) => ok(s.trim()),
    upper: (s) => ok(s.toUpperCase()),
    lower: (s) => ok(s.toLowerCase()),
    title: (s) => ok(s.toLowerCase().replace(/(^|[\s\-_/])(\p{L})/gu, (_, p, c) => p + c.toUpperCase())),
    sentence: (s) => ok(s.toLowerCase().replace(/(^\s*\p{L}|[.!?]\s+\p{L})/gu, (m) => m.toUpperCase())),
    collapseSpaces: (s) => ok(s.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim()),
    removeBlankLines: (s) => ok(s.split('\n').filter((l) => l.trim() !== '').join('\n')),
    sortLines: (s) => ok(s.split('\n').sort((a, b) => a.localeCompare(b)).join('\n')),
    sortLinesDesc: (s) => ok(s.split('\n').sort((a, b) => b.localeCompare(a)).join('\n')),
    dedupeLines: (s) => { const seen = new Set(); return ok(s.split('\n').filter((l) => { if (seen.has(l)) return false; seen.add(l); return true; }).join('\n')); },
    reverseLines: (s) => ok(s.split('\n').reverse().join('\n')),
    reverseText: (s) => {
      // Reverse by grapheme cluster so emoji sequences stay intact.
      if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        return ok(Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s), (x) => x.segment).reverse().join(''));
      }
      return ok(Array.from(s).reverse().join(''));
    },
    slugify: (s) => ok(wordsOf(s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')).join('-')),
    snakeCase: (s) => ok(wordsOf(s).join('_')),
    kebabCase: (s) => ok(wordsOf(s).join('-')),
    camelCase: (s) => { const w = wordsOf(s); return ok(w.map((x, i) => i === 0 ? x : x[0].toUpperCase() + x.slice(1)).join('')); },
    pascalCase: (s) => ok(wordsOf(s).map((x) => x[0].toUpperCase() + x.slice(1)).join('')),
    stripHtml: (s) => ok(s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').trim()),
    extractUrls: (s) => ok((s.match(/https?:\/\/[^\s<>"')]+/gi) || []).map((u) => u.replace(/[.,;:!?]+$/, '')).join('\n')),
    extractEmails: (s) => ok((s.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).join('\n')),
    extractNumbers: (s) => ok((s.match(/[+-]?\d+(?:\.\d+)?/g) || []).join('\n')),
    bulletList: (s) => ok(s.split('\n').filter((l) => l.trim()).map((l) => '• ' + l.trim().replace(/^[•\-*]\s*/, '')).join('\n')),
    numberedList: (s) => ok(s.split('\n').filter((l) => l.trim()).map((l, i) => (i + 1) + '. ' + l.trim().replace(/^\d+[.)]\s*/, '')).join('\n')),
    quoteLines: (s) => ok(s.split('\n').map((l) => '> ' + l).join('\n')),
    wrapQuotes: (s) => ok('"' + s.replace(/"/g, '\\"') + '"'),
    jsonPretty: (s) => { try { return ok(JSON.stringify(JSON.parse(s), null, 2)); } catch (_) { return fail('Not valid JSON.'); } },
    jsonMinify: (s) => { try { return ok(JSON.stringify(JSON.parse(s))); } catch (_) { return fail('Not valid JSON.'); } },
    base64Encode: (s) => {
      try {
        if (typeof Buffer !== 'undefined') return ok(Buffer.from(s, 'utf8').toString('base64'));
        const bytes = new TextEncoder().encode(s); let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        return ok(btoa(bin));
      } catch (_) { return fail('Could not encode.'); }
    },
    base64Decode: (s) => {
      const t = s.trim().replace(/\s/g, '');
      if (!t || !/^[A-Za-z0-9+/]+={0,2}$/.test(t) || t.length % 4 === 1 ||
          (t.includes('=') && t.length % 4 !== 0)) return fail('Not valid Base64.');
      try {
        if (typeof Buffer !== 'undefined') return ok(Buffer.from(t, 'base64').toString('utf8'));
        const bin = atob(t);
        return ok(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
      } catch (_) { return fail('Not valid Base64.'); }
    },
    urlEncode: (s) => ok(encodeURIComponent(s)),
    urlDecode: (s) => { try { return ok(decodeURIComponent(s.trim())); } catch (_) { return fail('Not valid URL encoding.'); } },
    removeDigits: (s) => ok(s.replace(/\d/g, '')),
    onlyDigits: (s) => ok(s.replace(/\D/g, '')),
  };
  function applyTransform(name, text) {
    if (typeof text !== 'string') return fail('Nothing to transform.');
    if (text.length > LIMITS.maxTextMax) return fail('Text is too large to transform.');
    const fn = TRANSFORMS[name];
    if (!fn) return fail('Unknown transform.');
    try { return fn(text); } catch (_) { return fail('Transform failed.'); }
  }

  function textStats(text) {
    const s = String(text || '');
    const words = s.trim() ? s.trim().split(/\s+/).length : 0;
    return {
      characters: s.length,
      charactersNoSpaces: s.replace(/\s/g, '').length,
      words,
      lines: s === '' ? 0 : s.split('\n').length,
      sentences: (s.match(/[^.!?]+[.!?]+/g) || []).length,
      readingMinutes: words === 0 ? 0 : Math.max(1, Math.round(words / 200)),
    };
  }

  function computeStats(state, now) {
    const ts = Number(now) || Date.now();
    const dayStart = new Date(ts); dayStart.setHours(0, 0, 0, 0);
    const byCategory = {}; const byType = { text: 0, image: 0 };
    let pinned = 0, chars = 0, copies = 0, today = 0, largest = 0;
    for (const it of state.items) {
      byCategory[it.category] = (byCategory[it.category] || 0) + 1;
      byType[it.type] = (byType[it.type] || 0) + 1;
      if (it.pinned) pinned++;
      if (it.type === 'text') chars += it.content.length;
      copies += it.copies || 0;
      if (it.createdAt >= dayStart.getTime()) today++;
      largest = Math.max(largest, it.content.length);
    }
    return {
      total: state.items.length, pinned, unpinned: state.items.length - pinned,
      snippets: state.snippets.length, byCategory, byType,
      totalCharacters: chars, totalCopies: copies, addedToday: today,
      largestItemSize: largest,
      capacityUsedPercent: state.settings.maxItems ? Math.min(100, Math.round(state.items.length / state.settings.maxItems * 100)) : 0,
    };
  }

  function exportData(state, now) {
    return JSON.stringify({
      app: 'ARJO Clip', schema: SCHEMA, exportedAt: new Date(Number(now) || Date.now()).toISOString(),
      items: state.items, snippets: state.snippets, settings: state.settings,
    }, null, 2);
  }

  /* Import: validate everything, never trust the file. mode: 'merge'|'replace'. */
  function importData(state, jsonText, mode) {
    if (typeof jsonText !== 'string' || !jsonText.trim()) return { ok: false, error: 'Empty file.' };
    if (jsonText.length > LIMITS.maxImportBytes) return { ok: false, error: 'File is too large.' };
    let parsed;
    try { parsed = JSON.parse(jsonText); } catch (_) { return { ok: false, error: 'Not valid JSON.' }; }
    if (!isPlainObject(parsed) || parsed.app !== 'ARJO Clip' ||
        (!Array.isArray(parsed.items) && !Array.isArray(parsed.snippets))) {
      return { ok: false, error: 'Not an ARJO Clip export.' };
    }
    if (parsed.schema !== SCHEMA) {
      return { ok: false, error: Number(parsed.schema) > SCHEMA
        ? 'This backup was made by a newer version of ARJO Clip.'
        : 'Not an ARJO Clip export.' };
    }
    // Rebuild through normalizeState: strips unknown/prototype fields by construction.
    const incoming = normalizeState(parsed);
    if (mode === 'replace') {
      state.items = incoming.items; state.snippets = incoming.snippets;
      state.settings = incoming.settings;
      enforceCap(state);
      return { ok: true, added: state.items.length, skipped: 0, snippets: state.snippets.length };
    }
    let skipped = 0;
    const addedItems = [];
    const hashes = new Set(state.items.map((i) => i.hash));
    const ids = new Set(state.items.map((i) => i.id));
    for (const item of incoming.items) {
      if (hashes.has(item.hash)) { skipped++; continue; }
      if (ids.has(item.id)) item.id = makeId(item.createdAt);
      ids.add(item.id); hashes.add(item.hash);
      state.items.push(item); addedItems.push(item);
    }
    state.items.sort((a, b) => b.updatedAt - a.updatedAt);
    const evicted = enforceCap(state);
    // Report only what actually survived the cap, never a false success.
    const added = addedItems.filter((i) => state.items.includes(i)).length;
    skipped += addedItems.length - added;
    let snAdded = 0, snippetsSkipped = 0;
    const snIds = new Set(state.snippets.map((s) => s.id));
    const snKeys = new Set(state.snippets.map((s) => s.title + '\n' + s.category + '\n' + s.text));
    for (const sn of incoming.snippets) {
      const key = sn.title + '\n' + sn.category + '\n' + sn.text;
      if (snKeys.has(key)) { snippetsSkipped++; continue; }
      if (state.snippets.length >= LIMITS.maxSnippets) { snippetsSkipped++; continue; }
      if (snIds.has(sn.id)) sn.id = makeId(sn.createdAt);
      snIds.add(sn.id); snKeys.add(key); state.snippets.push(sn); snAdded++;
    }
    return { ok: true, added, skipped, snippets: snAdded, snippetsSkipped, evicted };
  }

  /* Merge main-side additions (clipboard capture / import) into a renderer
     state that has unsaved local edits, without discarding those edits.
     `base` is the last state known from main; only entries that are new or
     changed in `incoming` relative to `base` are applied, and only where the
     local copy was not itself edited since `base`. */
  function mergeExternalAdditions(local, base, incoming) {
    if (!isPlainObject(local) || !isPlainObject(incoming)) return 0;
    const baseItems = new Map((base && Array.isArray(base.items) ? base.items : []).map((i) => [i.id, i]));
    const localItems = new Map(local.items.map((i) => [i.id, i]));
    const localHashes = new Set(local.items.map((i) => i.hash));
    let changed = 0;
    for (const item of Array.isArray(incoming.items) ? incoming.items : []) {
      const inBase = baseItems.get(item.id);
      const inLocal = localItems.get(item.id);
      if (!inBase && !inLocal) {
        if (local.settings.dedupe && localHashes.has(item.hash)) continue;
        local.items.push(JSON.parse(JSON.stringify(item)));
        localHashes.add(item.hash); changed++;
      } else if (inBase && inLocal && JSON.stringify(inLocal) === JSON.stringify(inBase) &&
                 JSON.stringify(item) !== JSON.stringify(inBase)) {
        local.items[local.items.indexOf(inLocal)] = JSON.parse(JSON.stringify(item));
        changed++;
      }
    }
    const baseSn = new Map((base && Array.isArray(base.snippets) ? base.snippets : []).map((x) => [x.id, x]));
    const localSn = new Map(local.snippets.map((x) => [x.id, x]));
    for (const sn of Array.isArray(incoming.snippets) ? incoming.snippets : []) {
      const inBase = baseSn.get(sn.id);
      const inLocal = localSn.get(sn.id);
      if (!inBase && !inLocal) { local.snippets.push(JSON.parse(JSON.stringify(sn))); changed++; }
      else if (inBase && inLocal && JSON.stringify(inLocal) === JSON.stringify(inBase) &&
               JSON.stringify(sn) !== JSON.stringify(inBase)) {
        local.snippets[local.snippets.indexOf(inLocal)] = JSON.parse(JSON.stringify(sn));
        changed++;
      }
    }
    if (incoming.settings && base && JSON.stringify(local.settings) === JSON.stringify(base.settings)) {
      local.settings = sanitizeSettings(incoming.settings);
    }
    local.items.sort((a, b) => b.updatedAt - a.updatedAt);
    enforceCap(local);
    return changed;
  }

  function previewText(item, max) {
    if (!item) return '';
    if (item.type === 'image') return 'Image ' + (item.width || '?') + ' × ' + (item.height || '?');
    const limit = clampInt(max, 10, 2000, 240);
    const flat = item.content.replace(/\s+/g, ' ').trim();
    let cut = flat.slice(0, limit - 1);
    if (cut.length && cut.charCodeAt(cut.length - 1) >= 0xD800 && cut.charCodeAt(cut.length - 1) <= 0xDBFF) cut = cut.slice(0, -1);
    return flat.length > limit ? cut + '…' : flat;
  }
  function relativeTime(ts, now) {
    const diff = Math.max(0, (Number(now) || Date.now()) - (Number(ts) || 0));
    const sec = Math.floor(diff / 1000);
    if (sec < 5) return 'just now';
    if (sec < 60) return sec + 's ago';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ago';
    const day = Math.floor(hr / 24);
    if (day < 30) return day + 'd ago';
    return new Date(ts).toISOString().slice(0, 10);
  }

  return {
    SCHEMA, CATEGORIES, CUSTOM_CATEGORIES, ALL_CATEGORIES, LIMITS,
    clampInt, hashString, makeId, sanitizeSettings, detectCategory,
    sanitizeItem, sanitizeSnippet, emptyState, normalizeState, enforceCap,
    estimateStateBytes, createCaptureGate, seedCaptureGate, markBaselinePending, decideCapture,
    createImageCache, lookupImageCache, storeImageCache, imageGateHash,
    addItem, findItem, togglePin, deleteItem, restoreItem, clearHistory,
    setCategory, markCopied, filterItems, upsertSnippet, deleteSnippet,
    expandSnippet, TRANSFORMS, applyTransform, textStats, computeStats,
    exportData, importData, mergeExternalAdditions, previewText, relativeTime,
  };
});
