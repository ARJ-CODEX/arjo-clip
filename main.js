'use strict';
const { app, BrowserWindow, clipboard, ipcMain, dialog, shell, globalShortcut, nativeImage, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./src/core.js');
const storage = require('./src/storage.js');

const SMOKE = process.env.ARJO_CLIP_SMOKE === '1';
/* Anchor href / window-open URLs are normalized by Chromium: a bare origin
   gains a trailing slash (https://arj-apps.pages.dev -> .../pages.dev/).
   Allow both spellings or two of the three A.R.J links silently do nothing. */
const ALLOWED_EXTERNAL = new Set([
  'https://github.com/ARJ-CODEX',
  'https://arj-apps.pages.dev',
  'https://arj-apps.pages.dev/',
  'https://arj-donate.pages.dev',
  'https://arj-donate.pages.dev/',
]);

let win = null;
let state = core.emptyState();
let dataFile = null;
let pollTimer = null;
/* Capture gate (core): lastHash = clipboard content already accounted for,
   suppressHash/suppressImage = our own copy-back, skipped once. Seeded with
   the current clipboard at startup and on resume so pre-existing content
   (e.g. a password copied while paused) is never captured. */
const gate = core.createCaptureGate();
let rev = 0; // bumped on main-side changes (capture/import) for save-race merge
let saveChain = Promise.resolve();

function loadState() {
  dataFile = path.join(app.getPath('userData'), 'arjo-clip.json');
  state = storage.loadStateFile(dataFile);
}

/* Saves are chained so overlapping saves cannot interleave/corrupt. */
function saveState() {
  const snapshot = state;
  saveChain = saveChain.then(
    () => storage.saveStateFile(dataFile, snapshot),
    () => storage.saveStateFile(dataFile, snapshot));
  return saveChain;
}

function stateWithRev() { return Object.assign({}, state, { rev }); }
function sendState(saveError) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('clip:state',
      Object.assign(stateWithRev(), saveError ? { saveError } : {}));
  }
}
let captureSaveFailed = false; // warn once per failure streak, not per capture

/* Clipboard descriptor: what is on the clipboard, identified cheaply.
   Text is read as capture would store it (truncated to the configured
   maximum). An image is only FINGERPRINTED — a native hash of the raw
   bytes the clipboard owner offers, no decode/resize/PNG-encode — so an
   unchanged image costs one buffer read + hash per poll instead of a full
   re-encode every interval. Materializing (decode + downscale + encode)
   happens once per distinct fingerprint, via materializeImage below.
   Shared by polling and baseline seeding so seeded hashes always match. */
const imageCache = core.createImageCache();
const IMAGE_FORMATS = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp'];

function fingerprintBuffer(format, buf) {
  return crypto.createHash('sha1').update(format).update('\0').update(buf).digest('hex');
}
/* PNG IHDR dimensions without decoding; null for other/corrupt formats. */
function pngDimensions(buf) {
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function readClipboardDescriptor() {
  const text = clipboard.readText();
  if (text && text.trim()) {
    return { type: 'text', content: text.slice(0, state.settings.maxTextLength) };
  }
  if (!state.settings.captureImages) return null;
  const formats = clipboard.availableFormats();
  const format = IMAGE_FORMATS.find((f) => formats.includes(f));
  if (format) {
    const buf = clipboard.readBuffer(format);
    if (buf && buf.length) {
      const dims = format === 'image/png' ? pngDimensions(buf) : null;
      return {
        type: 'image', fingerprint: fingerprintBuffer(format, buf),
        width: dims ? dims.width : 0, height: dims ? dims.height : 0,
      };
    }
  }
  // No raw image format offered (or empty buffer): fall back to hashing
  // the decoded bitmap. Still no resize/encode unless it is captured.
  const img = clipboard.readImage();
  if (img && !img.isEmpty()) {
    const size = img.getSize();
    const fp = crypto.createHash('sha1')
      .update(size.width + 'x' + size.height + '\0').update(img.toBitmap()).digest('hex');
    return { type: 'image', fingerprint: fp, width: size.width, height: size.height, img };
  }
  return null;
}

function descriptorHash(desc) {
  return desc.type === 'text'
    ? core.hashString('text\n' + desc.content)
    : core.imageGateHash(desc.fingerprint);
}

/* Decode + downscale + encode a clipboard image ONCE per fingerprint.
   Returns the storable item fields, or null when oversize/unreadable;
   oversize is cached too, so it is not re-encoded on every poll. */
function materializeImage(desc) {
  const cached = core.lookupImageCache(imageCache, desc.fingerprint);
  if (cached) {
    return cached.oversize ? null
      : { type: 'image', content: cached.content, width: cached.width, height: cached.height };
  }
  const img = desc.img || clipboard.readImage();
  if (!img || img.isEmpty()) return null;
  const size = img.getSize();
  let toStore = img;
  const maxDim = 1600;
  if (size.width > maxDim || size.height > maxDim) {
    const scale = maxDim / Math.max(size.width, size.height);
    toStore = img.resize({ width: Math.round(size.width * scale), height: Math.round(size.height * scale) });
  }
  const dataUrl = toStore.toDataURL();
  if (dataUrl.length > core.LIMITS.maxImageBytes) {
    core.storeImageCache(imageCache, desc.fingerprint, { oversize: true });
    return null;
  }
  const s2 = toStore.getSize();
  core.storeImageCache(imageCache, desc.fingerprint,
    { content: dataUrl, width: s2.width, height: s2.height });
  return { type: 'image', content: dataUrl, width: s2.width, height: s2.height };
}

/* Baseline the gate with whatever is on the clipboard right now, without
   storing it. Called at startup and whenever capture (re)starts or a capture
   channel is newly enabled, so only content copied afterwards is captured. */
function seedCaptureBaseline() {
  try {
    const desc = readClipboardDescriptor(); // fingerprint only: no encode
    core.seedCaptureGate(gate, desc ? descriptorHash(desc) : '');
  } catch (_) {
    core.markBaselinePending(gate); // fail closed, never capture unbaselined
  }
}

/* True when a settings change must re-baseline the clipboard: resuming from
   pause, enabling image capture, or changing the text truncation length
   (which changes the hash of the content already on the clipboard). */
function needsBaseline(before, after) {
  if (after.paused) return false;
  return before.paused ||
    (!before.captureImages && after.captureImages) ||
    before.maxTextLength !== after.maxTextLength;
}

function pollClipboard() {
  if (state.settings.paused) return;
  try {
    const desc = readClipboardDescriptor();
    if (!desc) { core.seedCaptureGate(gate, ''); return; }
    const hash = descriptorHash(desc);
    if (desc.type === 'image' && gate.suppressImage && hash !== gate.suppressHash) {
      // Fallback when the exact copy-back fingerprint was not learned at
      // copy time: matching dimensions right after a copy-back means it
      // is our own image, not a new capture.
      let { width, height } = desc;
      if (!width || !height) {
        const cached = core.lookupImageCache(imageCache, desc.fingerprint);
        if (cached) { width = cached.width; height = cached.height; }
      }
      if (!width || !height) {
        const img = desc.img || clipboard.readImage();
        if (img && !img.isEmpty()) { const s = img.getSize(); width = s.width; height = s.height; }
      }
      const match = width === gate.suppressImage.width &&
        height === gate.suppressImage.height && Date.now() <= gate.suppressImage.until;
      gate.suppressImage = null;
      if (match) { gate.lastHash = hash; gate.suppressHash = ''; return; }
    } else if (desc.type === 'text') {
      gate.suppressImage = null;
    }
    // Unchanged / baselined / suppressed: decide BEFORE materializing, so
    // an unchanged image is never decoded or re-encoded.
    if (!core.decideCapture(gate, hash)) return;
    const raw = desc.type === 'text' ? desc : materializeImage(desc);
    if (!raw) return; // oversize/unreadable: gate already baselined it
    const result = core.addItem(state, raw);
    if (result.added || result.reason === 'duplicate') {
      rev++; sendState();
      // A capture that cannot be saved must not look safely stored: warn
      // (once per failure streak) instead of silently rolling back on restart.
      saveState().then((ok) => {
        if (!ok && !captureSaveFailed) {
          captureSaveFailed = true;
          sendState('Could not save to disk. New captures will not survive a restart.');
        } else if (ok) captureSaveFailed = false;
      });
    }
  } catch (err) {
    console.error('ARJO Clip: clipboard poll failed:', err.message);
  }
}

function restartPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  pollTimer = setInterval(pollClipboard, state.settings.pollIntervalMs);
  if (pollTimer.unref) pollTimer.unref();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120, height: 760, minWidth: 480, minHeight: 560,
    title: 'ARJO Clip',
    icon: path.join(__dirname, 'assets', 'icon-256.png'),
    backgroundColor: '#14100c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  // External links: allowlist only, always in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (ALLOWED_EXTERNAL.has(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  const indexUrl = require('url').pathToFileURL(path.join(__dirname, 'src', 'index.html')).href;
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== indexUrl && !url.startsWith(indexUrl + '#') && !url.startsWith(indexUrl + '?')) {
      event.preventDefault();
    }
  });
  win.on('closed', () => { win = null; });
  return win;
}

function registerIpc() {
  const fromMainWindow = (e) => !!win && !win.isDestroyed() && e.sender === win.webContents;
  ipcMain.handle('clip:get-state', (e) => (fromMainWindow(e) ? stateWithRev() : core.emptyState()));

  ipcMain.handle('clip:save-state', async (e, incoming) => {
    if (!fromMainWindow(e)) return Object.assign(stateWithRev(), { saveError: 'Rejected.' });
    // Renderer state is untrusted input: rebuild through normalizeState.
    // Preserve main-side paused/poll settings merging via the same sanitizer.
    const baseRev = Number(incoming && incoming.rev) || 0;
    const next = core.normalizeState(incoming);
    if (baseRev !== rev) {
      // A capture/import landed while the renderer was saving. Union-merge so
      // the newly captured item is never lost; in this rare race an item the
      // renderer just deleted may reappear and can simply be deleted again.
      const nextIds = new Set(next.items.map((i) => i.id));
      const nextHashes = new Set(next.items.map((i) => i.hash));
      for (const item of state.items) {
        if (!nextIds.has(item.id) && !nextHashes.has(item.hash)) next.items.push(item);
      }
      const snIds = new Set(next.snippets.map((s) => s.id));
      for (const sn of state.snippets) if (!snIds.has(sn.id)) next.snippets.push(sn);
      next.items.sort((a, b) => b.updatedAt - a.updatedAt);
      core.enforceCap(next);
    }
    const pollChanged = next.settings.pollIntervalMs !== state.settings.pollIntervalMs;
    const baseline = needsBaseline(state.settings, next.settings);
    state = next;
    // Resume/enable must not capture what is already on the clipboard
    // (e.g. a password copied while paused): baseline it, store nothing.
    if (baseline) seedCaptureBaseline();
    rev++;
    const savedOk = await saveState();
    if (pollChanged) restartPolling();
    return Object.assign(stateWithRev(), { saveError: savedOk ? '' : 'Could not save to disk. Your changes are still on screen.' });
  });

  ipcMain.handle('clip:copy', (e, payload) => {
    if (!fromMainWindow(e)) return { ok: false, error: 'Rejected.' };
    if (!payload || typeof payload !== 'object') return { ok: false, error: 'Invalid copy request.' };
    try {
      if (payload.type === 'image') {
        if (typeof payload.content !== 'string' ||
            !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(payload.content) ||
            payload.content.length > core.LIMITS.maxImageBytes) return { ok: false, error: 'Invalid image.' };
        const img = nativeImage.createFromDataURL(payload.content);
        if (img.isEmpty()) return { ok: false, error: 'Invalid image.' };
        const sz = img.getSize();
        const scale = Math.max(sz.width, sz.height) > 1600 ? 1600 / Math.max(sz.width, sz.height) : 1;
        clipboard.writeImage(img);
        /* Learn the exact fingerprint of what we just wrote (verified by
           bitmap, so a racing clipboard write by another app is never
           mistaken for ours), prime the poll cache with the stored data
           URL, and suppress exactly that fingerprint once. Only when the
           readback is unavailable fall back to the dimensions heuristic. */
        gate.suppressHash = core.hashString('image\n' + payload.content);
        gate.lastHash = gate.suppressHash;
        gate.suppressImage = null;
        let readback = 'unavailable'; // 'exact' | 'other' | 'unavailable'
        try {
          const desc = readClipboardDescriptor();
          if (desc && desc.type === 'image' &&
              (!desc.width || (desc.width === sz.width && desc.height === sz.height))) {
            const back = desc.img || clipboard.readImage();
            const sameBitmap = back && !back.isEmpty() &&
              crypto.createHash('sha1').update(back.toBitmap()).digest('hex') ===
              crypto.createHash('sha1').update(img.toBitmap()).digest('hex');
            if (sameBitmap) {
              gate.suppressHash = core.imageGateHash(desc.fingerprint);
              gate.lastHash = gate.suppressHash;
              core.storeImageCache(imageCache, desc.fingerprint, {
                content: payload.content,
                width: Math.round(sz.width * scale), height: Math.round(sz.height * scale),
              });
              readback = 'exact';
            } else {
              readback = 'other'; // someone else's image: never suppress it
            }
          } else if (desc) {
            readback = 'other';
          }
        } catch (_) { readback = 'unavailable'; }
        if (readback === 'unavailable') {
          gate.suppressImage = { width: Math.round(sz.width * scale), height: Math.round(sz.height * scale), until: Date.now() + 5000 };
        }
      } else {
        let text = typeof payload.content === 'string' ? payload.content.slice(0, core.LIMITS.maxTextMax) : '';
        if (text.length && text.charCodeAt(text.length - 1) >= 0xD800 && text.charCodeAt(text.length - 1) <= 0xDBFF) text = text.slice(0, -1);
        if (!text) return { ok: false, error: 'Nothing to copy.' };
        gate.suppressHash = core.hashString('text\n' + text.slice(0, state.settings.maxTextLength));
        gate.lastHash = gate.suppressHash;
        gate.suppressImage = null;
        clipboard.writeText(text);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: 'Copy failed: ' + err.message };
    }
  });

  ipcMain.handle('clip:read-clipboard-text', (e) => {
    if (!fromMainWindow(e)) return '';
    try { return clipboard.readText().slice(0, core.LIMITS.maxTextMax); } catch (_) { return ''; }
  });

  ipcMain.handle('clip:export', async (e) => {
    if (!fromMainWindow(e)) return { ok: false, error: 'Rejected.' };
    const result = await dialog.showSaveDialog(win, {
      title: 'Export ARJO Clip history',
      defaultPath: 'arjo-clip-export.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    try {
      const payload = core.exportData(state);
      await fs.promises.writeFile(result.filePath, payload, { mode: 0o600 });
      // mode only applies to new files; an existing export target may be
      // world-readable, and clipboard history is sensitive.
      await fs.promises.chmod(result.filePath, 0o600).catch(() => {});
      const written = await fs.promises.stat(result.filePath);
      if (written.size !== Buffer.byteLength(payload)) return { ok: false, error: 'Export verification failed.' };
      // Only reachable when pinned items exceed the size budget: the file is
      // written, but say honestly that this app could not re-import it.
      const warning = written.size > core.LIMITS.maxImportBytes
        ? 'Warning: this export is larger than the import limit and cannot be re-imported. Unpin or delete large items and export again.'
        : '';
      return { ok: true, path: result.filePath, warning };
    } catch (err) {
      return { ok: false, error: 'Export failed: ' + err.message };
    }
  });

  ipcMain.handle('clip:import', async (e, mode) => {
    if (!fromMainWindow(e)) return { ok: false, error: 'Rejected.' };
    const result = await dialog.showOpenDialog(win, {
      title: 'Import ARJO Clip history',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    try {
      const stat = await fs.promises.stat(result.filePaths[0]);
      if (stat.size > core.LIMITS.maxImportBytes) return { ok: false, error: 'File is too large.' };
      const text = await fs.promises.readFile(result.filePaths[0], 'utf8');
      const settingsBefore = state.settings;
      const outcome = core.importData(state, text, mode === 'replace' ? 'replace' : 'merge');
      if (outcome.ok) {
        // A replace-import can resume capture / enable a channel: the
        // content already on the clipboard must not be captured for it.
        if (needsBaseline(settingsBefore, state.settings)) seedCaptureBaseline();
        rev++;
        const savedOk = await saveState();
        restartPolling(); sendState();
        if (!savedOk) return { ok: false, error: 'Imported, but could not save to disk. It will not survive a restart.' };
      }
      return outcome;
    } catch (err) {
      return { ok: false, error: 'Import failed: ' + err.message };
    }
  });

  ipcMain.handle('clip:open-external', (e, url) => {
    if (!fromMainWindow(e)) return { ok: false, error: 'Rejected.' };
    if (ALLOWED_EXTERNAL.has(url)) { shell.openExternal(url); return { ok: true }; }
    return { ok: false, error: 'Link not allowed.' };
  });
}

async function runSmoke() {
  const out = { ok: false, checks: [] };
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('load timeout')), 15000);
      win.webContents.once('did-finish-load', () => { clearTimeout(t); resolve(); });
    });
    await new Promise((r) => setTimeout(r, 600));
    // Seed realistic + adversarial content through the real IPC save path.
    await win.webContents.executeJavaScript(`(async () => {
      const core = window.ClipCore;
      const st = core.emptyState();
      for (let i = 0; i < 28; i++) core.addItem(st, { type: 'text', content: i < 24 ? 'https://example.com/' + i : 'Seed item ' + i }, Date.now() - i * 60000);
      core.addItem(st, { type: 'text', content: 'x'.repeat(4000) });
      core.addItem(st, { type: 'text', content: '<script>alert(1)</' + 'script> not markup' });
      core.upsertSnippet(st, { title: 'Seed snippet', text: 'Hello {{date}}' });
      core.upsertSnippet(st, { title: 'x'.repeat(120), text: 'long title overflow check' });
      const saved = await window.clipApi.saveState(st);
      return saved.items.length;
    })()`);
    // Reload so the renderer loads the persisted state exactly as on launch.
    win.webContents.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await new Promise((r) => setTimeout(r, 500));
    const seeded = await win.webContents.executeJavaScript(`(() => ({
      cards: document.querySelectorAll('#historyList .card').length,
      scriptInjected: !!document.querySelector('#historyList script'),
      countLine: document.querySelector('#historyCount').textContent,
    }))()`);
    out.seeded = seeded;
    const drawer = await win.webContents.executeJavaScript(`(() => {
      document.querySelector('#menuBtn').click();
      const d = document.querySelector('#drawer');
      const foot = document.querySelector('.arj-menu-foot');
      const r = foot.getBoundingClientRect();
      return { open: d.classList.contains('is-open'),
               footInView: r.bottom <= window.innerHeight + 1 && r.top >= 0,
               menuLinks: d.querySelectorAll('.arj-links a').length };
    })()`);
    await new Promise((r) => setTimeout(r, 400));
    out.drawer = drawer;
    out.extra = await win.webContents.executeJavaScript(`(async () => {
      const hrefs = Array.from(document.querySelectorAll('.arj-links a')).map((a) => a.href);
      document.querySelector('[data-view="stats"]').click();
      await new Promise((r) => setTimeout(r, 250));
      const fills = Array.from(document.querySelectorAll('.bar-fill'));
      const ratios = fills.map((f) => {
        const track = f.parentElement.getBoundingClientRect().width;
        return track ? Math.round(f.getBoundingClientRect().width / track * 100) : -1;
      });
      document.querySelector('[data-view="snippets"]').click();
      await new Promise((r) => setTimeout(r, 250));
      const cardOverflow = Array.from(document.querySelectorAll('#snippetList .card'))
        .reduce((m, c) => Math.max(m, c.scrollWidth - c.clientWidth), 0);
      document.querySelector('[data-view="history"]').click();
      await new Promise((r) => setTimeout(r, 250));
      return { hrefs, ratios, cardOverflow };
    })()`);
    // Practical clipboard checks (fresh3 blockers): a real image on the
    // Xvfb clipboard is captured exactly once across many polls, copy-back
    // does not duplicate it, and lowering maxTextLength preserves a long
    // existing item through the normalize round-trip.
    core.addItem(state, { type: 'text', content: 'L'.repeat(50000) });
    state.settings.maxTextLength = 1000;
    const preservedLong = core.normalizeState(JSON.parse(JSON.stringify(state)))
      .items.some((i) => i.content.length === 50000);
    state.settings.maxTextLength = 100000;
    const bmp = Buffer.alloc(800 * 600 * 4);
    let seed = 7;
    for (let i = 0; i < bmp.length; i++) { seed = (seed * 1103515245 + 12345) % 2147483648; bmp[i] = seed >> 16; }
    clipboard.writeImage(nativeImage.createFromBitmap(bmp, { width: 800, height: 600 }));
    await new Promise((r) => setTimeout(r, 2200)); // several poll intervals
    const imageCount1 = state.items.filter((i) => i.type === 'image').length;
    await new Promise((r) => setTimeout(r, 1800)); // unchanged: no re-capture
    const imageCount2 = state.items.filter((i) => i.type === 'image').length;
    await win.webContents.executeJavaScript(`(async () => {
      const st = await window.clipApi.getState();
      const img = st.items.find((i) => i.type === 'image');
      if (img) await window.clipApi.copy({ type: 'image', content: img.content });
    })()`);
    await new Promise((r) => setTimeout(r, 1800)); // copy-back: no duplicate
    const imageCount3 = state.items.filter((i) => i.type === 'image').length;
    out.clipCheck = { preservedLong, imageCount1, imageCount2, imageCount3 };
    if (process.env.ARJO_CLIP_SHOT) {
      const image = await win.webContents.capturePage();
      require('fs').writeFileSync(process.env.ARJO_CLIP_SHOT, image.toPNG());
    }
    const sizes = [[1120, 760], [820, 620], [520, 700], [480, 560]];
    for (const [w, h] of sizes) {
      win.setSize(w, h);
      await new Promise((r) => setTimeout(r, 350));
      const report = await win.webContents.executeJavaScript(`(() => {
        const de = document.documentElement;
        const footer = document.querySelector('.arj-footer');
        const main = document.querySelector('main');
        const list = document.querySelector('#historyList');
        const fr = footer.getBoundingClientRect();
        const mr = main.getBoundingClientRect();
        return {
          title: document.title,
          innerW: window.innerWidth, innerH: window.innerHeight,
          scrollW: de.scrollWidth, clientW: de.clientWidth,
          hOverflow: de.scrollWidth > de.clientWidth + 1,
          footerBottom: Math.round(fr.bottom), footerTop: Math.round(fr.top),
          mainBottom: Math.round(mr.bottom),
          footerOverlapsMain: fr.top < mr.bottom - 1,
          listScrollable: list ? getComputedStyle(list).overflowY : 'missing',
          links: document.querySelectorAll('.arj-links a').length,
          copyText: (document.querySelector('.arj-footer .arj-copy')||{}).textContent || '',
          hasGuide: !!document.querySelector('#view-guide'),
          bridge: typeof window.clipApi,
        };
      })()`);
      out.checks.push({ size: w + 'x' + h, ...report });
    }
    out.ok = drawer.open && drawer.footInView && drawer.menuLinks === 3 && seeded.cards === 30 && !seeded.scriptInjected &&
      out.clipCheck.preservedLong && out.clipCheck.imageCount1 === 1 &&
      out.clipCheck.imageCount2 === 1 && out.clipCheck.imageCount3 === 1 &&
      out.extra.hrefs.includes('https://arj-apps.pages.dev/') && out.extra.hrefs.includes('https://arj-donate.pages.dev/') &&
      out.extra.ratios.length >= 2 && out.extra.ratios[0] >= 95 && out.extra.ratios[1] > 0 && out.extra.ratios[1] < 50 &&
      out.extra.cardOverflow <= 1 &&
      out.checks.every((c) => !c.hOverflow && !c.footerOverlapsMain && c.links === 6 &&
      c.copyText.trim() === '© A.R.J' && c.hasGuide && c.bridge === 'object');
  } catch (err) {
    out.error = err.message;
  }
  console.log('ARJO_CLIP_SMOKE ' + JSON.stringify(out));
  app.exit(out.ok ? 0 : 1);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !SMOKE) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    loadState();
    registerIpc();
    createWindow();
    // Never capture whatever was already on the clipboard before launch.
    seedCaptureBaseline();
    restartPolling();
    try {
      const shortcutOk = globalShortcut.register('CommandOrControl+Shift+V', () => {
        if (!win) { createWindow(); return; }
        if (win.isVisible()) win.hide(); else { win.show(); win.focus(); }
      });
      if (!shortcutOk) console.error('ARJO Clip: global shortcut unavailable (already in use).');
    } catch (_) { /* shortcut unavailable on this desktop; app still works */ }
    if (SMOKE) runSmoke();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('will-quit', () => {
    if (pollTimer) clearInterval(pollTimer);
    try { globalShortcut.unregisterAll(); } catch (_) { /* already gone */ }
  });
}
