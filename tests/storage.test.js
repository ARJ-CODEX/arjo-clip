'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../src/core.js');
const storage = require('../src/storage.js');

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-clip-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'arjo-clip.json');
}
function bigState(marker) {
  const st = core.normalizeState({ items: [], snippets: [],
    settings: { maxItems: 300, maxTextLength: 500000 } });
  const big = 'x'.repeat(499990);
  for (let i = 0; i < 45; i++) {
    core.addItem(st, { type: 'text', content: big + marker + String(i).padStart(9, '0') }, 1000 + i);
  }
  return st;
}

test('blocker: >20MiB own state file saves, reloads, and refreshes .bak', async (t) => {
  const file = tmpFile(t);
  const first = bigState('A');
  assert.equal(await storage.saveStateFile(file, first), true);
  assert.ok(fs.statSync(file).size > 20 * 1024 * 1024, 'state file exceeds old 20MiB cap');
  // Reload must honour the large main file, not roll back to empty/.bak.
  let loaded = storage.loadStateFile(file);
  assert.equal(loaded.items.length, 45);
  assert.ok(loaded.items[0].content.includes('A'));
  // Second save: .bak must refresh from the >20MiB previous file.
  const second = bigState('B');
  assert.equal(await storage.saveStateFile(file, second), true);
  assert.ok(fs.statSync(file + '.bak').size > 20 * 1024 * 1024, '.bak refreshed at full size');
  loaded = storage.loadStateFile(file);
  assert.ok(loaded.items[0].content.includes('B'), 'newest state loads');
  // Corrupt main file falls back to the (large, current) backup, not empty.
  fs.writeFileSync(file, '{corrupt');
  loaded = storage.loadStateFile(file);
  assert.equal(loaded.items.length, 45);
  assert.ok(loaded.items[0].content.includes('A'), 'backup is the previous good state');
  // A further save must not overwrite the good .bak with the corrupt main.
  assert.equal(await storage.saveStateFile(file, second), true);
  fs.writeFileSync(file, '{corrupt again');
  loaded = storage.loadStateFile(file);
  assert.ok(loaded.items[0].content.includes('A'), 'corrupt main never overwrote good .bak');
});

test('storage: missing files start empty; save failure resolves false', async (t) => {
  const file = tmpFile(t);
  assert.equal(storage.loadStateFile(file).items.length, 0);
  const st = core.emptyState();
  core.addItem(st, { type: 'text', content: 'hello' }, 1000);
  assert.equal(await storage.saveStateFile(file, st), true);
  assert.equal(storage.loadStateFile(file).items[0].content, 'hello');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'owner-only permissions');
  // Unwritable target (a directory where the file should be): honest false.
  const dirAsFile = path.join(path.dirname(file), 'adir');
  fs.mkdirSync(dirAsFile);
  assert.equal(await storage.saveStateFile(dirAsFile, st), false);
});
