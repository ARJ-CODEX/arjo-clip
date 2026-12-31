'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('src/index.html');
const css = read('src/styles.css');
const renderer = read('src/renderer.js');
const main = read('main.js');

test('A.R.J links: 3 circular icons in menu footer and fixed bottom bar, © A.R.J no year', () => {
  assert.equal((html.match(/class="arj-links"/g) || []).length, 2);
  for (const url of ['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev']) {
    assert.equal(html.split(url).length - 1, 2, url + ' appears in menu + footer');
  }
  assert.equal((html.match(/© A\.R\.J<\/p>/g) || []).length, 2);
  assert.ok(!/© A\.R\.J \d{4}/.test(html), 'no year after © A.R.J');
  assert.ok(!/By A\.R\.J/.test(html + renderer + read('README.md') + read('GUIDE.md')), 'no "By A.R.J"');
  assert.match(css, /\.arj-footer\s*\{[^}]*position:\s*fixed/);
  assert.match(css, /\.arj-links a\s*\{[^}]*border-radius:\s*50%/);
});

test('footer space is reserved so it cannot overlap main content', () => {
  assert.match(css, /main\s*\{[^}]*height:\s*calc\(100vh - var\(--header-h\) - var\(--footer-h\)\)/);
  assert.match(css, /\.toast-region\s*\{[^}]*bottom:\s*calc\(var\(--footer-h\)/);
});

test('overflow/scroll guards present', () => {
  assert.match(css, /overflow-x:\s*hidden/);
  assert.match(css, /\.card-list\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.chips\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /minmax\(min\(320px, 100%\), 1fr\)/);
  assert.ok(!/#fff\b|#ffffff\b|background:\s*white/i.test(css), 'no pure white in CSS');
});

test('security: CSP, no inline script/style, renderer never uses innerHTML with data', () => {
  assert.match(html, /Content-Security-Policy[^>]*script-src 'self'/);
  assert.ok(!/<script(?![^>]*src=)/.test(html), 'no inline script');
  assert.ok(!/\sstyle=/.test(html), 'no inline style attributes');
  assert.ok(!/\.innerHTML\s*=/.test(renderer), 'renderer must not assign innerHTML');
  assert.match(main, /contextIsolation:\s*true/);
  assert.match(main, /nodeIntegration:\s*false/);
  assert.match(main, /sandbox:\s*true/);
  assert.match(main, /ALLOWED_EXTERNAL/);
});

test('all views and guide present; license proprietary', () => {
  for (const v of ['history', 'snippets', 'transform', 'stats', 'settings', 'guide']) {
    assert.ok(html.includes('id="view-' + v + '"'), v);
  }
  assert.match(read('LICENSE'), /A\.R\.J Proprietary License/);
  assert.ok(read('README.md').includes('ARJO Clip'));
  assert.ok(read('GUIDE.md').includes('Keyboard shortcuts'));
});

test('icons and link assets exist', () => {
  for (const f of ['assets/icon-512.png', 'assets/icon-256.png', 'assets/icon-128.png',
                   'assets/icon-64.png', 'assets/icon-48.png',
                   'assets/arj-home.webp', 'assets/arj-donate.webp']) {
    assert.ok(fs.statSync(path.join(root, f)).size > 0, f);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.main, 'main.js');
  assert.ok(pkg.devDependencies.electron);
});

test('regression: trailing-slash A.R.J links allowed in main allowlist', () => {
  // Chromium normalizes anchor href for a bare origin to .../ (trailing slash).
  assert.ok(main.includes("'https://arj-apps.pages.dev/'"));
  assert.ok(main.includes("'https://arj-donate.pages.dev/'"));
  assert.ok(renderer.includes('api.openExternal(a.href)'));
  assert.match(renderer, /Could not open that link/);
});
test('regression: navigation locked to index, IPC sender checked, export chmod', () => {
  assert.match(main, /pathToFileURL/);
  assert.ok(!/startsWith\('file:\/\/'\)/.test(main), 'no blanket file:// navigation');
  assert.match(main, /fromMainWindow/);
  assert.match(main, /chmod\(result\.filePath, 0o600\)/);
  assert.match(main, /saveError/);
});
test('regression: render cap, focus preservation, modal shortcut guard, overflow', () => {
  assert.match(renderer, /historyLimit = 200/);
  assert.match(renderer, /Show more/);
  assert.match(renderer, /data-focus-key|dataset\.focusKey/);
  assert.match(renderer, /restoreFocus/);
  assert.match(renderer, /shortcuts must not act behind the dialog/);
  assert.match(renderer, /mergeExternalAdditions/);
  assert.match(css, /\.card \{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.modal-card \{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(html, /id="searchInput"[^>]*maxlength="200"/);
});
test('blocker wiring: baseline seeded at startup/resume/import, own state not size-gated', () => {
  assert.match(main, /needsBaseline\(state\.settings, next\.settings\)/);
  assert.match(main, /needsBaseline\(settingsBefore, state\.settings\)/);
  assert.ok((main.match(/seedCaptureBaseline\(\)/g) || []).length >= 3,
    'seeded at startup, on save-state transition, and on import transition');
  assert.match(main, /markBaselinePending/);
  const storage = read('src/storage.js');
  assert.ok(!storage.includes('maxImportBytes'),
    'own state file/.bak must never be gated by the import size cap');
  assert.match(main, /captureSaveFailed/);
  assert.match(renderer, /incoming\.saveError/);
});
test('blocker wiring fresh3: existing text preserved, image fingerprint before encode', () => {
  const core = read('src/core.js');
  assert.match(core, /preserveExisting \? LIMITS\.maxTextMax : st\.maxTextLength/);
  assert.match(core, /sanitizeItem\(r, state\.settings, true\)/);
  assert.match(renderer, /kept unchanged; the new maximum applies to new captures only/);
  // Poll path fingerprints raw clipboard bytes and decides before encoding:
  // toDataURL must live only in materializeImage, after the gate decision.
  assert.match(main, /availableFormats\(\)/);
  assert.match(main, /readBuffer\(format\)/);
  assert.match(main, /createHash\('sha1'\)/);
  assert.equal((main.match(/toDataURL\(\)/g) || []).length, 1,
    'exactly one encode site (materializeImage)');
  const poll = main.slice(main.indexOf('function pollClipboard'));
  assert.ok(poll.indexOf('decideCapture(gate, hash)') < poll.indexOf('materializeImage(desc)'),
    'gate decision precedes materializing in the poll path');
  assert.match(main, /storeImageCache\(imageCache, desc\.fingerprint/);
  assert.ok(!main.includes('readClipboardRaw'), 'old per-poll encode path gone');
});
