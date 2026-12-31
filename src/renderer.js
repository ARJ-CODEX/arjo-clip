'use strict';
/* ARJO Clip renderer. All user content is inserted with textContent /
   createElement — never innerHTML — so clipboard text cannot inject markup. */
(function () {
  const core = window.ClipCore;
  const api = window.clipApi || null;
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  let state = core.emptyState();
  let baseRev = 0;
  let activeCategory = 'all';
  let saveInFlight = false;
  let saveQueued = false;
  let confirmResolve = null;
  let lastMain = core.emptyState(); // last state known from main (race merge base)
  let historyLimit = 200;
  let snippetLimit = 200;
  let settingsDirty = false;
  const cloneState = (st) => JSON.parse(JSON.stringify(
    { schema: 1, items: st.items, snippets: st.snippets, settings: st.settings }));

  const CATEGORY_LABELS = {
    all: 'All', text: 'Text', url: 'Links', email: 'Email', code: 'Code',
    number: 'Numbers', color: 'Colors', path: 'Paths', image: 'Images',
    snippet: 'Snippets', work: 'Work', personal: 'Personal', important: 'Important', later: 'Later',
  };
  const TRANSFORM_LABELS = [
    ['trim', 'Trim'], ['upper', 'UPPERCASE'], ['lower', 'lowercase'], ['title', 'Title Case'],
    ['sentence', 'Sentence case'], ['collapseSpaces', 'Collapse spaces'],
    ['removeBlankLines', 'Remove blank lines'], ['sortLines', 'Sort lines A–Z'],
    ['sortLinesDesc', 'Sort lines Z–A'], ['dedupeLines', 'Remove duplicate lines'],
    ['reverseLines', 'Reverse lines'], ['reverseText', 'Reverse text'],
    ['slugify', 'Slugify'], ['snakeCase', 'snake_case'], ['kebabCase', 'kebab-case'],
    ['camelCase', 'camelCase'], ['pascalCase', 'PascalCase'], ['stripHtml', 'Strip HTML'],
    ['extractUrls', 'Extract links'], ['extractEmails', 'Extract emails'],
    ['extractNumbers', 'Extract numbers'], ['bulletList', 'Bullet list'],
    ['numberedList', 'Numbered list'], ['quoteLines', 'Quote lines'],
    ['wrapQuotes', 'Wrap in quotes'], ['jsonPretty', 'JSON pretty'], ['jsonMinify', 'JSON minify'],
    ['base64Encode', 'Base64 encode'], ['base64Decode', 'Base64 decode'],
    ['urlEncode', 'URL encode'], ['urlDecode', 'URL decode'],
    ['removeDigits', 'Remove digits'], ['onlyDigits', 'Only digits'],
  ];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function toast(message, actionLabel, actionFn) {
    const box = el('div', 'toast');
    box.appendChild(el('span', '', message));
    if (actionLabel && actionFn) {
      const btn = el('button', 'btn btn-small', actionLabel);
      btn.addEventListener('click', () => { actionFn(); box.remove(); });
      box.appendChild(btn);
    }
    const region = $('#toastRegion');
    while (region.children.length >= 4) region.firstElementChild.remove();
    region.appendChild(box);
    setTimeout(() => box.remove(), 6000);
  }

  function confirmDialog(title, text, yesLabel) {
    if (confirmResolve) return Promise.resolve(false); // one dialog at a time
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmYes').textContent = yesLabel || 'Yes';
    $('#confirmModal').hidden = false;
    $('#confirmNo').focus();
    return new Promise((resolve) => { confirmResolve = resolve; });
  }
  function closeConfirm(value) {
    $('#confirmModal').hidden = true;
    if (confirmResolve) { confirmResolve(value); confirmResolve = null; }
  }
  $('#confirmYes').addEventListener('click', () => closeConfirm(true));
  $('#confirmNo').addEventListener('click', () => closeConfirm(false));
  $('#confirmModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeConfirm(false); });

  /* Persistence with race guard: overlapping saves queue instead of
     interleaving; main merges if a clipboard capture raced our save. */
  async function persist() {
    if (!api) {
      try { localStorage.setItem('arjo-clip-state', JSON.stringify(state)); return true; }
      catch (_) { toast('Could not save. Your changes are still on screen.'); return false; }
    }
    if (saveInFlight) { saveQueued = true; return true; }
    saveInFlight = true;
    const sent = cloneState(state);
    try {
      const saved = await api.saveState(Object.assign({}, state, { rev: baseRev }));
      if (saved) {
        baseRev = Number(saved.rev) || 0;
        const normalized = core.normalizeState(saved);
        if (saveQueued) {
          // Local edits landed while saving: merge main-side additions
          // (e.g. a clipboard capture) instead of overwriting those edits.
          core.mergeExternalAdditions(state, sent, normalized);
        } else {
          state = normalized;
        }
        lastMain = cloneState(normalized);
        renderAll();
        if (saved.saveError) { toast(saved.saveError); return false; }
      }
      return true;
    } catch (_) {
      toast('Could not save. Your changes are still on screen.');
      return false;
    } finally {
      saveInFlight = false;
      if (saveQueued) { saveQueued = false; persist(); }
    }
  }

  function applyState(incoming) {
    baseRev = Number(incoming && incoming.rev) || 0;
    const normalized = core.normalizeState(incoming);
    if (saveInFlight || saveQueued) {
      // A capture arrived while a local save is in flight: merge only the
      // main-side additions so unsaved local edits are never discarded.
      core.mergeExternalAdditions(state, lastMain, normalized);
    } else {
      state = normalized;
    }
    lastMain = cloneState(normalized);
    renderAll();
    if (incoming && incoming.saveError) toast(incoming.saveError);
  }

  /* Rebuilding card lists must not drop keyboard focus to <body>. */
  function captureFocus() {
    const ae = document.activeElement;
    return ae && ae.dataset && ae.dataset.focusKey ? ae.dataset.focusKey : null;
  }
  function restoreFocus(key) {
    if (!key) return;
    const target = Array.from(document.querySelectorAll('[data-focus-key]'))
      .find((n) => n.dataset.focusKey === key);
    if (target) target.focus();
  }

  async function copyPayload(payload, successMessage) {
    if (api) {
      const result = await api.copy(payload);
      if (!result || !result.ok) { toast((result && result.error) || 'Copy failed.'); return false; }
    } else if (payload.type === 'text' && navigator.clipboard) {
      try { await navigator.clipboard.writeText(payload.content); }
      catch (_) { toast('Copy failed in this browser.'); return false; }
    } else {
      toast('Copy is available in the desktop app.');
      return false;
    }
    if (successMessage) toast(successMessage);
    return true;
  }

  /* ---- views / drawer ---- */
  function showView(name) {
    $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === 'view-' + name));
    $$('.nav-item').forEach((n) => n.classList.toggle('is-active', n.dataset.view === name));
    if (name === 'stats') renderStats();
    if (name === 'settings') fillSettings();
    closeDrawer();
  }
  function openDrawer() {
    $('#drawer').classList.add('is-open');
    $('#backdrop').hidden = false;
    $('#menuBtn').setAttribute('aria-expanded', 'true');
  }
  function closeDrawer() {
    $('#drawer').classList.remove('is-open');
    $('#backdrop').hidden = true;
    $('#menuBtn').setAttribute('aria-expanded', 'false');
  }
  $('#menuBtn').addEventListener('click', () => {
    if ($('#drawer').classList.contains('is-open')) closeDrawer(); else openDrawer();
  });
  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#backdrop').addEventListener('click', closeDrawer);
  $$('.nav-item').forEach((n) => n.addEventListener('click', () => showView(n.dataset.view)));

  /* External A.R.J links go through the allowlisted main-process handler. */
  $$('.arj-links a').forEach((a) => a.addEventListener('click', async (e) => {
    if (!api) return;
    e.preventDefault();
    const result = await api.openExternal(a.href);
    if (!result || !result.ok) toast('Could not open that link.');
  }));

  /* ---- history ---- */
  function visibleItems() {
    return core.filterItems(state.items, {
      query: $('#searchInput').value,
      category: activeCategory,
      pinnedOnly: $('#pinnedOnly').checked,
      sort: $('#sortSelect').value,
    });
  }

  function renderChips() {
    const wrap = $('#categoryChips');
    wrap.replaceChildren();
    const counts = { all: state.items.length };
    for (const it of state.items) counts[it.category] = (counts[it.category] || 0) + 1;
    for (const cat of core.ALL_CATEGORIES) {
      if (cat !== 'all' && !counts[cat] && activeCategory !== cat) continue;
      const chip = el('button', 'chip' + (cat === activeCategory ? ' is-active' : ''),
        CATEGORY_LABELS[cat] + ' (' + (counts[cat] || 0) + ')');
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', cat === activeCategory ? 'true' : 'false');
      chip.addEventListener('click', () => { activeCategory = cat; historyLimit = 200; renderHistory(); });
      wrap.appendChild(chip);
    }
  }

  function renderHistory() {
    const focusKey = captureFocus();
    renderChips();
    const items = visibleItems();
    const shown = items.slice(0, historyLimit);
    $('#historyCount').textContent = (items.length > shown.length
      ? 'Showing first ' + shown.length + ' of ' + items.length + ' matching items (' + state.items.length + ' total)'
      : items.length + ' of ' + state.items.length + ' items shown') +
      (state.settings.paused ? ' — capture is paused' : '');
    const list = $('#historyList');
    list.replaceChildren();
    if (items.length === 0) {
      const empty = el('div', 'empty');
      empty.appendChild(el('p', '', state.items.length === 0
        ? 'Nothing here yet. Copy some text or an image in any app and it will appear here.'
        : 'No items match this search or filter.'));
      list.appendChild(empty);
      restoreFocus(focusKey);
      return;
    }
    // Render at most historyLimit cards: 2000 cards with selects/images
    // would make the list unusable long before the cap is reached.
    shown.forEach((item, index) => list.appendChild(historyCard(item, index)));
    if (items.length > shown.length) {
      const more = el('button', 'btn btn-ghost show-more',
        'Show more (' + (items.length - shown.length) + ' remaining)');
      more.dataset.focusKey = 'history-show-more';
      more.addEventListener('click', () => { historyLimit += 200; renderHistory(); });
      list.appendChild(more);
    }
    restoreFocus(focusKey);
  }

  function historyCard(item, index) {
    const card = el('article', 'card' + (item.pinned ? ' is-pinned' : ''));
    if (item.type === 'image') {
      const img = document.createElement('img');
      img.className = 'preview-img';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = item.content;
      img.alt = 'Copied image ' + (item.width || '?') + ' by ' + (item.height || '?');
      card.appendChild(img);
    } else {
      card.appendChild(el('p', 'card-preview', item.content));
    }
    const meta = el('div', 'card-meta');
    meta.appendChild(el('span', 'badge', CATEGORY_LABELS[item.category] || item.category));
    if (item.pinned) meta.appendChild(el('span', 'badge', 'Pinned'));
    meta.appendChild(el('span', '', core.relativeTime(item.updatedAt)));
    meta.appendChild(el('span', '', item.type === 'image'
      ? (item.width || '?') + ' × ' + (item.height || '?')
      : item.content.length + ' characters'));
    if (item.copies) meta.appendChild(el('span', '', 'Copied ' + item.copies + '×'));
    if (index < 9) meta.appendChild(el('span', '', 'Ctrl+' + (index + 1)));
    card.appendChild(meta);

    const actions = el('div', 'card-actions');
    const copyBtn = el('button', 'btn btn-small btn-primary', 'Copy');
    copyBtn.dataset.focusKey = 'hist-copy-' + item.id;
    copyBtn.addEventListener('click', () => copyItem(item));
    actions.appendChild(copyBtn);

    const pinBtn = el('button', 'btn btn-small', item.pinned ? 'Unpin' : 'Pin');
    pinBtn.dataset.focusKey = 'hist-pin-' + item.id;
    pinBtn.setAttribute('aria-pressed', item.pinned ? 'true' : 'false');
    pinBtn.addEventListener('click', () => { core.togglePin(state, item.id); persist(); renderHistory(); });
    actions.appendChild(pinBtn);

    if (item.type === 'text') {
      const trBtn = el('button', 'btn btn-small', 'Transform');
      trBtn.dataset.focusKey = 'hist-transform-' + item.id;
      trBtn.addEventListener('click', () => {
        $('#transformInput').value = item.content;
        $('#transformOutput').value = '';
        updateTransformStats();
        showView('transform');
      });
      actions.appendChild(trBtn);
      const snBtn = el('button', 'btn btn-small', 'Save as snippet');
      snBtn.dataset.focusKey = 'hist-snippet-' + item.id;
      snBtn.addEventListener('click', () => {
        $('#snippetId').value = '';
        $('#snippetTitle').value = core.previewText(item, 60);
        $('#snippetText').value = item.content;
        showView('snippets');
        $('#snippetTitle').focus();
      });
      actions.appendChild(snBtn);
    }

    const catSelect = document.createElement('select');
    catSelect.dataset.focusKey = 'hist-category-' + item.id;
    catSelect.setAttribute('aria-label', 'Category');
    for (const cat of core.ALL_CATEGORIES) {
      if (cat === 'all') continue;
      const opt = el('option', '', CATEGORY_LABELS[cat]);
      opt.value = cat;
      if (cat === item.category) opt.selected = true;
      catSelect.appendChild(opt);
    }
    catSelect.addEventListener('change', () => {
      core.setCategory(state, item.id, catSelect.value);
      persist(); renderHistory();
    });
    actions.appendChild(catSelect);

    const delBtn = el('button', 'btn btn-small btn-danger', 'Delete');
    delBtn.dataset.focusKey = 'hist-delete-' + item.id;
    delBtn.addEventListener('click', () => {
      const removed = core.deleteItem(state, item.id);
      persist(); renderHistory();
      if (removed) {
        toast('Item deleted.', 'Undo', () => {
          const restored = core.restoreItem(state, removed);
          if (!restored) {
            toast('Could not restore — it is already in history, or the history is full of pinned items.');
            return;
          }
          persist(); renderHistory();
        });
      }
    });
    actions.appendChild(delBtn);
    card.appendChild(actions);
    return card;
  }

  async function copyItem(item) {
    const done = await copyPayload({ type: item.type, content: item.content }, 'Copied to clipboard.');
    if (done) { core.markCopied(state, item.id); persist(); renderHistory(); }
  }

  $('#searchInput').addEventListener('input', () => { historyLimit = 200; renderHistory(); });
  $('#sortSelect').addEventListener('change', () => { historyLimit = 200; renderHistory(); });
  $('#pinnedOnly').addEventListener('change', () => { historyLimit = 200; renderHistory(); });
  $('#clearBtn').addEventListener('click', async () => {
    if (state.items.length === 0) { toast('History is already empty.'); return; }
    const keep = state.settings.keepPinnedOnClear;
    const pinnedCount = state.items.filter((i) => i.pinned).length;
    const ok = await confirmDialog('Clear history?',
      'This removes ' + (keep ? state.items.length - pinnedCount : state.items.length) + ' items' +
      (keep && pinnedCount ? ' and keeps ' + pinnedCount + ' pinned.' : '.') +
      ' This cannot be undone.', 'Clear history');
    if (!ok) return;
    const removed = core.clearHistory(state);
    renderHistory();
    if (await persist()) toast('Cleared ' + removed + ' items.');
  });

  /* ---- pause ---- */
  function renderPause() {
    $('#pauseBtn').textContent = state.settings.paused ? 'Resume capture' : 'Pause capture';
    $('#statusLine').textContent = state.settings.paused
      ? 'Capture paused — nothing new is being stored'
      : 'Clipboard history, on this device only';
  }
  function togglePause() {
    state.settings.paused = !state.settings.paused;
    persist(); renderPause(); renderHistory();
    toast(state.settings.paused ? 'Capture paused.' : 'Capture resumed.');
  }
  $('#pauseBtn').addEventListener('click', togglePause);

  /* ---- snippets ---- */
  function renderSnippets() {
    const focusKey = captureFocus();
    const q = $('#snippetSearch').value.trim().toLowerCase();
    const list = $('#snippetList');
    list.replaceChildren();
    const matching = state.snippets.filter((s) =>
      !q || (s.title + ' ' + s.text + ' ' + s.category).toLowerCase().includes(q));
    const shown = matching.slice(0, snippetLimit);
    if (shown.length === 0) {
      list.appendChild(el('div', 'empty', state.snippets.length === 0
        ? 'No snippets yet. Save your first one above.'
        : 'No snippets match this search.'));
      restoreFocus(focusKey);
      return;
    }
    for (const sn of shown) {
      const card = el('article', 'card');
      card.appendChild(el('strong', '', sn.title));
      card.appendChild(el('p', 'card-preview', sn.text));
      const meta = el('div', 'card-meta');
      meta.appendChild(el('span', 'badge', CATEGORY_LABELS[sn.category] || sn.category));
      if (sn.uses) meta.appendChild(el('span', '', 'Used ' + sn.uses + '×'));
      card.appendChild(meta);
      const actions = el('div', 'card-actions');
      const copyBtn = el('button', 'btn btn-small btn-primary', 'Copy');
      copyBtn.dataset.focusKey = 'snip-copy-' + sn.id;
      copyBtn.addEventListener('click', async () => {
        let clip = '';
        if (api) { try { clip = await api.readClipboardText(); } catch (_) { clip = ''; } }
        const expanded = core.expandSnippet(sn.text, { clipboard: clip });
        const done = await copyPayload({ type: 'text', content: expanded },
          expanded.length > core.LIMITS.maxTextMax
            ? 'Snippet copied (truncated to ' + core.LIMITS.maxTextMax + ' characters).'
            : 'Snippet copied.');
        if (done) { sn.uses += 1; persist(); renderSnippets(); }
      });
      actions.appendChild(copyBtn);
      const editBtn = el('button', 'btn btn-small', 'Edit');
      editBtn.dataset.focusKey = 'snip-edit-' + sn.id;
      editBtn.addEventListener('click', () => {
        $('#snippetId').value = sn.id;
        $('#snippetTitle').value = sn.title;
        $('#snippetCategory').value = sn.category;
        $('#snippetText').value = sn.text;
        $('#snippetSaveBtn').textContent = 'Save changes';
        $('#snippetCancelBtn').hidden = false;
        $('#snippetTitle').focus();
      });
      actions.appendChild(editBtn);
      const delBtn = el('button', 'btn btn-small btn-danger', 'Delete');
      delBtn.dataset.focusKey = 'snip-delete-' + sn.id;
      delBtn.addEventListener('click', async () => {
        const ok = await confirmDialog('Delete snippet?', '“' + sn.title + '” will be removed.', 'Delete');
        if (!ok) return;
        core.deleteSnippet(state, sn.id);
        persist(); renderSnippets();
        toast('Snippet deleted.');
      });
      actions.appendChild(delBtn);
      card.appendChild(actions);
      list.appendChild(card);
    }
    if (matching.length > shown.length) {
      const more = el('button', 'btn btn-ghost show-more',
        'Show more (' + (matching.length - shown.length) + ' remaining)');
      more.dataset.focusKey = 'snippet-show-more';
      more.addEventListener('click', () => { snippetLimit += 200; renderSnippets(); });
      list.appendChild(more);
    }
    restoreFocus(focusKey);
  }
  function resetSnippetForm() {
    $('#snippetForm').reset();
    $('#snippetId').value = '';
    $('#snippetSaveBtn').textContent = 'Save snippet';
    $('#snippetCancelBtn').hidden = true;
  }
  $('#snippetForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const result = core.upsertSnippet(state, {
      id: $('#snippetId').value || undefined,
      title: $('#snippetTitle').value,
      text: $('#snippetText').value,
      category: $('#snippetCategory').value,
    });
    if (!result.ok) {
      toast(result.reason === 'cap' ? 'Snippet limit reached.' : 'Give the snippet a title and text.');
      return;
    }
    const snippetTruncated = result.snippet.text.length < $('#snippetText').value.length ||
      result.snippet.title.length < $('#snippetTitle').value.trim().length;
    resetSnippetForm(); renderSnippets();
    if (await persist()) {
      toast(snippetTruncated
        ? 'Snippet saved (truncated to the title/text limits).'
        : 'Snippet saved.');
    }
  });
  $('#snippetCancelBtn').addEventListener('click', resetSnippetForm);
  $('#snippetSearch').addEventListener('input', () => { snippetLimit = 200; renderSnippets(); });

  /* ---- transform ---- */
  function updateTransformStats() {
    const s = core.textStats($('#transformInput').value);
    $('#transformStats').textContent = s.characters + ' characters · ' + s.words + ' words · ' +
      s.lines + ' lines · about ' + s.readingMinutes + ' min read';
  }
  function buildTransformButtons() {
    const wrap = $('#transformButtons');
    wrap.replaceChildren();
    for (const [name, label] of TRANSFORM_LABELS) {
      const btn = el('button', 'btn btn-small', label);
      btn.addEventListener('click', () => {
        const result = core.applyTransform(name, $('#transformInput').value);
        if (!result.ok) {
          $('#transformError').textContent = result.error;
          $('#transformOutput').value = '';
          return;
        }
        $('#transformError').textContent = '';
        $('#transformOutput').value = result.value;
      });
      wrap.appendChild(btn);
    }
  }
  $('#transformInput').addEventListener('input', updateTransformStats);
  $('#transformClear').addEventListener('click', () => {
    $('#transformInput').value = ''; $('#transformOutput').value = '';
    $('#transformError').textContent = ''; updateTransformStats();
  });
  $('#transformFromClipboard').addEventListener('click', async () => {
    if (api) {
      $('#transformInput').value = await api.readClipboardText();
    } else if (navigator.clipboard && navigator.clipboard.readText) {
      try { $('#transformInput').value = await navigator.clipboard.readText(); }
      catch (_) { toast('Clipboard read is not allowed here.'); return; }
    }
    updateTransformStats();
  });
  $('#transformCopy').addEventListener('click', () => {
    const value = $('#transformOutput').value;
    if (!value) { toast('Run a transform first.'); return; }
    copyPayload({ type: 'text', content: value },
      value.length > core.LIMITS.maxTextMax
        ? 'Result copied (truncated to ' + core.LIMITS.maxTextMax + ' characters).'
        : 'Result copied.');
  });
  $('#transformSave').addEventListener('click', () => {
    const value = $('#transformOutput').value;
    if (!value) { toast('Run a transform first.'); return; }
    const result = core.addItem(state, { type: 'text', content: value });
    persist(); renderHistory();
    toast(result.added && value.length > state.settings.maxTextLength
      ? 'Saved to history (truncated to ' + state.settings.maxTextLength + ' characters).'
      : result.added ? 'Saved to history.'
      : result.reason === 'duplicate' ? 'Already in history — moved to the top.'
      : result.reason === 'cap-pinned' ? 'Not saved — history is full of pinned items.'
      : 'Not saved — nothing valid to save.');
  });
  $('#transformSwap').addEventListener('click', () => {
    const value = $('#transformOutput').value;
    if (!value) { toast('Run a transform first.'); return; }
    $('#transformInput').value = value;
    $('#transformOutput').value = '';
    updateTransformStats();
  });

  /* ---- stats ---- */
  function renderStats() {
    const s = core.computeStats(state);
    const cards = [
      [s.total, 'History items'], [s.pinned, 'Pinned'], [s.addedToday, 'Added today'],
      [s.snippets, 'Snippets'], [s.byType.text || 0, 'Text items'], [s.byType.image || 0, 'Images'],
      [s.totalCharacters.toLocaleString(), 'Characters stored'], [s.totalCopies, 'Copy-backs'],
      [s.capacityUsedPercent + '%', 'Of ' + state.settings.maxItems + '-item limit used'],
    ];
    const grid = $('#statsGrid');
    grid.replaceChildren();
    for (const [num, label] of cards) {
      const card = el('div', 'stat-card');
      card.appendChild(el('div', 'num', String(num)));
      card.appendChild(el('div', 'lbl', label));
      grid.appendChild(card);
    }
    const cats = $('#statsCategories');
    cats.replaceChildren();
    const entries = Object.entries(s.byCategory).sort((a, b) => b[1] - a[1]);
    if (entries.length === 0) { cats.appendChild(el('p', 'muted', 'No items yet.')); return; }
    const max = entries[0][1];
    for (const [cat, count] of entries) {
      const row = el('div', 'bar-row');
      row.appendChild(el('span', '', CATEGORY_LABELS[cat] || cat));
      const track = el('div', 'bar-track');
      const fill = el('div', 'bar-fill');
      fill.style.width = Math.max(3, Math.round(count / max * 100)) + '%';
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(el('span', '', String(count)));
      cats.appendChild(row);
    }
  }

  /* ---- settings + backup ---- */
  function fillSettings() {
    if (settingsDirty) return; // never discard unsaved settings edits
    $('#setMaxItems').value = state.settings.maxItems;
    $('#setPoll').value = state.settings.pollIntervalMs;
    $('#setMaxText').value = state.settings.maxTextLength;
    $('#setCaptureImages').checked = state.settings.captureImages;
    $('#setDedupe').checked = state.settings.dedupe;
    $('#setKeepPinned').checked = state.settings.keepPinnedOnClear;
    $('#setPaused').checked = state.settings.paused;
  }
  $('#settingsForm').addEventListener('input', () => { settingsDirty = true; });
  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const previousMaxText = state.settings.maxTextLength;
    state.settings = core.sanitizeSettings({
      maxItems: $('#setMaxItems').value,
      pollIntervalMs: $('#setPoll').value,
      maxTextLength: $('#setMaxText').value,
      captureImages: $('#setCaptureImages').checked,
      dedupe: $('#setDedupe').checked,
      keepPinnedOnClear: $('#setKeepPinned').checked,
      paused: $('#setPaused').checked,
    });
    const evicted = core.enforceCap(state);
    settingsDirty = false;
    fillSettings(); renderPause(); renderHistory();
    if (await persist()) {
      // Lowering the text maximum never truncates existing history: it
      // applies to new captures only. Say so, with the affected count.
      const longer = state.settings.maxTextLength < previousMaxText
        ? state.items.filter((i) => i.type === 'text' && i.content.length > state.settings.maxTextLength).length
        : 0;
      toast('Settings saved.' +
        (longer ? ' ' + longer + ' existing item' + (longer === 1 ? ' is' : 's are') +
          ' longer than the new maximum and kept unchanged; the new maximum applies to new captures only.' : '') +
        (evicted ? ' Removed ' + evicted + ' oldest unpinned items over the new limit.' : ''));
    }
  });
  $('#exportBtn').addEventListener('click', async () => {
    if (!api) { toast('Export is available in the desktop app.'); return; }
    const result = await api.exportData();
    if (result && result.ok) toast('Exported to ' + result.path + (result.warning ? '. ' + result.warning : ''));
    else if (result && !result.canceled) toast(result.error || 'Export failed.');
  });
  async function doImport(mode) {
    if (!api) { toast('Import is available in the desktop app.'); return; }
    if (mode === 'replace') {
      const ok = await confirmDialog('Replace everything?',
        'Your current history, snippets and settings will be replaced by the imported file.', 'Replace all');
      if (!ok) return;
    }
    const result = await api.importData(mode);
    if (result && result.ok) {
      toast('Imported ' + result.added + ' items' +
        (result.skipped ? ', skipped ' + result.skipped + ' duplicates or over-limit' : '') +
        ', ' + result.snippets + ' snippets' +
        (result.snippetsSkipped ? ' (' + result.snippetsSkipped + ' snippet duplicates skipped)' : '') +
        (result.evicted ? '. Removed ' + result.evicted + ' oldest unpinned items over the limit' : '') + '.');
    } else if (result && !result.canceled) {
      toast(result.error || 'Import failed.');
    }
  }
  $('#importMergeBtn').addEventListener('click', () => doImport('merge'));
  $('#importReplaceBtn').addEventListener('click', () => doImport('replace'));

  /* ---- keyboard ---- */
  document.addEventListener('keydown', (e) => {
    const target = e.target;
    const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
    if (e.key === 'Escape') {
      if (!$('#confirmModal').hidden) closeConfirm(false);
      else closeDrawer();
      return;
    }
    if (!$('#confirmModal').hidden) return; // shortcuts must not act behind the dialog
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); showView('history'); $('#searchInput').focus(); $('#searchInput').select();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault(); togglePause(); return;
    }
    if ((e.ctrlKey || e.metaKey) && /^[1-9]$/.test(e.key)) {
      const item = visibleItems()[Number(e.key) - 1];
      if (item) { e.preventDefault(); copyItem(item); }
      return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'm') {
      if ($('#drawer').classList.contains('is-open')) closeDrawer(); else openDrawer();
    }
  });

  function renderAll() {
    renderPause();
    renderHistory();
    renderSnippets();
    if ($('#view-stats').classList.contains('is-active')) renderStats();
  }

  /* ---- boot ---- */
  buildTransformButtons();
  updateTransformStats();
  (async function boot() {
    if (api) {
      try { applyState(await api.getState()); }
      catch (_) { renderAll(); }
      api.onState((incoming) => applyState(incoming));
    } else {
      try {
        const saved = localStorage.getItem('arjo-clip-state');
        if (saved) state = core.normalizeState(JSON.parse(saved));
      } catch (_) { state = core.emptyState(); }
      renderAll();
    }
  })();
})();
