'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/core.js');

const S = (over) => core.normalizeState(Object.assign({ items: [], snippets: [], settings: {} }, over || {}));
const add = (state, content, now) => core.addItem(state, { type: 'text', content }, now);

/* ---------- settings / boundary values (ISTQB BVA) ---------- */
test('settings clamp at boundaries and reject garbage', () => {
  assert.equal(core.sanitizeSettings({ maxItems: 1 }).maxItems, 10);
  assert.equal(core.sanitizeSettings({ maxItems: 99999 }).maxItems, 2000);
  assert.equal(core.sanitizeSettings({ maxItems: 10 }).maxItems, 10);
  assert.equal(core.sanitizeSettings({ maxItems: 2000 }).maxItems, 2000);
  assert.equal(core.sanitizeSettings({ pollIntervalMs: 0 }).pollIntervalMs, 250);
  assert.equal(core.sanitizeSettings({ pollIntervalMs: 99999 }).pollIntervalMs, 10000);
  assert.equal(core.sanitizeSettings({ maxTextLength: 'abc' }).maxTextLength, 100000);
  assert.equal(core.sanitizeSettings(null).maxItems, 300);
  assert.equal(core.sanitizeSettings('junk').paused, false);
  assert.equal(core.sanitizeSettings({ paused: 'yes' }).paused, false);
  assert.equal(core.sanitizeSettings({ paused: true }).paused, true);
  assert.equal(core.sanitizeSettings({ dedupe: false }).dedupe, false);
});

/* ---------- corrupt data tolerance ---------- */
test('normalizeState never throws on corrupt input', () => {
  for (const bad of [null, undefined, 42, 'x', [], { items: 'no' }, { items: [null, 1, {}, { content: 5 }] },
                     { items: [{ type: 'image', content: 'not-a-data-url' }] },
                     { snippets: [{ title: '', text: '' }, null] }, { settings: [] }]) {
    const st = core.normalizeState(bad);
    assert.ok(Array.isArray(st.items) && Array.isArray(st.snippets));
    assert.equal(st.schema, 1);
  }
});
test('normalizeState drops invalid items, keeps valid, dedupes, fixes duplicate ids', () => {
  const st = core.normalizeState({ items: [
    { id: 'same', type: 'text', content: 'hello', createdAt: 100, updatedAt: 100 },
    { id: 'same', type: 'text', content: 'world', createdAt: 200, updatedAt: 200 },
    { id: 'x', type: 'text', content: 'hello', createdAt: 300, updatedAt: 300 },
    { id: 'y', type: 'text', content: '   ' },
    { id: 'z', type: 'image', content: 'data:image/png;base64,iVBORw0KGgo=' },
    { id: 'bad id with spaces!', type: 'text', content: 'kept with new id' },
  ]});
  assert.equal(st.items.length, 4); // hello, world, image, kept
  assert.equal(new Set(st.items.map(i => i.id)).size, 4);
  assert.equal(st.items.filter(i => i.content === 'hello').length, 1);
});
test('control characters stripped, tab/newline kept, oversize text truncated', () => {
  const st = S({ settings: { maxTextLength: 1000 } });
  add(st, 'a\u0000b\u0007c\td\ne');
  assert.equal(st.items[0].content, 'abc\td\ne');
  add(st, 'x'.repeat(5000));
  assert.equal(st.items[0].content.length, 1000);
});
test('unknown category falls back to detected; custom category kept', () => {
  const st = core.normalizeState({ items: [
    { type: 'text', content: 'https://example.com', category: 'evil' },
    { type: 'text', content: 'note', category: 'work' },
  ]});
  assert.equal(st.items.find(i => i.content.startsWith('http')).category, 'url');
  assert.equal(st.items.find(i => i.content === 'note').category, 'work');
});

/* ---------- category detection (equivalence partitions) ---------- */
test('detectCategory partitions', () => {
  assert.equal(core.detectCategory('https://example.com/x?y=1'), 'url');
  assert.equal(core.detectCategory('user@example.com'), 'email');
  assert.equal(core.detectCategory('#e8b028'), 'color');
  assert.equal(core.detectCategory('rgb(1, 2, 3)'), 'color');
  assert.equal(core.detectCategory('1,234.56'), 'number');
  assert.equal(core.detectCategory('-42%'), 'number');
  assert.equal(core.detectCategory('/home/user/file.txt'), 'path');
  assert.equal(core.detectCategory('C:\\Users\\file.txt'), 'path');
  assert.equal(core.detectCategory('{"a":1}'), 'code');
  assert.equal(core.detectCategory('const x = 1;\nconsole.log(x);'), 'code');
  assert.equal(core.detectCategory('just some words here'), 'text');
  assert.equal(core.detectCategory(''), 'text');
  assert.equal(core.detectCategory('see https://example.com for details'), 'text');
});

/* ---------- add / dedupe / caps ---------- */
test('addItem dedupes by content and moves to top, preserving pin', () => {
  const st = S();
  add(st, 'first', 1000); add(st, 'second', 2000);
  core.togglePin(st, st.items.find(i => i.content === 'first').id);
  const r = add(st, 'first', 3000);
  assert.equal(r.added, false); assert.equal(r.reason, 'duplicate');
  assert.equal(st.items.length, 2);
  assert.equal(st.items[0].content, 'first');
  assert.equal(st.items[0].pinned, true);
});
test('dedupe off allows repeats', () => {
  const st = S({ settings: { dedupe: false } });
  add(st, 'same', 1); add(st, 'same', 2);
  assert.equal(st.items.length, 2);
});
test('cap evicts oldest unpinned, never pinned', () => {
  const st = S({ settings: { maxItems: 10 } });
  for (let i = 0; i < 10; i++) add(st, 'item-' + i, 1000 + i);
  core.togglePin(st, st.items.find(i => i.content === 'item-0').id); // oldest, pinned
  add(st, 'new', 5000);
  assert.equal(st.items.length, 10);
  assert.ok(st.items.some(i => i.content === 'item-0'), 'pinned oldest survives');
  assert.ok(!st.items.some(i => i.content === 'item-1'), 'oldest unpinned evicted');
  assert.ok(st.items.some(i => i.content === 'new'));
});
test('all pinned over cap: pinned stay, new unpinned honestly reported not added', () => {
  const st = S({ settings: { maxItems: 10 } });
  for (let i = 0; i < 10; i++) { add(st, 'p-' + i, 1000 + i); }
  st.items.forEach(i => { i.pinned = true; });
  const r = add(st, 'overflow', 9000);
  assert.equal(r.added, false); assert.equal(r.reason, 'cap-pinned');
  assert.equal(st.items.length, 10);
  assert.ok(st.items.every(i => i.pinned));
});
test('lowering maxItems via enforceCap trims to cap', () => {
  const st = S();
  for (let i = 0; i < 50; i++) add(st, 'n' + i, 1000 + i);
  st.settings.maxItems = 10;
  assert.equal(core.enforceCap(st), 40);
  assert.equal(st.items.length, 10);
  assert.equal(st.items[0].content, 'n49');
});
test('invalid add rejected', () => {
  const st = S();
  assert.equal(core.addItem(st, { type: 'text', content: '  ' }).added, false);
  assert.equal(core.addItem(st, null).added, false);
  assert.equal(core.addItem(st, { type: 'image', content: 'data:text/html;base64,PHNjcmlwdD4=' }).added, false);
  assert.equal(st.items.length, 0);
});

/* ---------- delete / restore / clear / pin / category / copies ---------- */
test('delete + restore round-trip, restore rejects duplicates', () => {
  const st = S(); add(st, 'a', 1); add(st, 'b', 2);
  const removed = core.deleteItem(st, st.items[0].id);
  assert.equal(st.items.length, 1);
  assert.ok(core.restoreItem(st, removed));
  assert.equal(st.items.length, 2);
  assert.equal(core.restoreItem(st, removed), null);
  assert.equal(core.deleteItem(st, 'missing'), null);
});
test('clear keeps pinned by default, clears all when asked', () => {
  const st = S(); add(st, 'a', 1); add(st, 'b', 2); add(st, 'c', 3);
  core.togglePin(st, st.items[0].id);
  assert.equal(core.clearHistory(st), 2);
  assert.equal(st.items.length, 1); assert.equal(st.items[0].pinned, true);
  assert.equal(core.clearHistory(st, false), 1);
  assert.equal(st.items.length, 0);
});
test('setCategory validates; markCopied bumps count and order', () => {
  const st = S(); add(st, 'a', 1000); add(st, 'b', 2000);
  const a = st.items.find(i => i.content === 'a');
  assert.equal(core.setCategory(st, a.id, 'all'), null);
  assert.equal(core.setCategory(st, a.id, 'nope'), null);
  assert.equal(core.setCategory(st, a.id, 'important').category, 'important');
  core.markCopied(st, a.id, 5000);
  assert.equal(st.items[0].content, 'a'); assert.equal(st.items[0].copies, 1);
});

/* ---------- filter / search / sort ---------- */
test('filterItems query, category, pinned, type, sorts', () => {
  const st = S();
  add(st, 'Hello World', 1000); add(st, 'https://example.com', 2000); add(st, 'hello again', 3000);
  core.togglePin(st, st.items.find(i => i.content === 'Hello World').id);
  assert.equal(core.filterItems(st.items, { query: 'HELLO' }).length, 2);
  assert.equal(core.filterItems(st.items, { category: 'url' }).length, 1);
  assert.equal(core.filterItems(st.items, { pinnedOnly: true }).length, 1);
  assert.equal(core.filterItems(st.items, { type: 'image' }).length, 0);
  assert.equal(core.filterItems(st.items, { sort: 'oldest' })[0].content, 'Hello World');
  assert.equal(core.filterItems(st.items, { sort: 'pinned' })[0].pinned, true);
  assert.equal(core.filterItems(st.items, { sort: 'alpha' })[0].content, 'hello again');
  assert.equal(core.filterItems(null, {}).length, 0);
  assert.equal(core.filterItems(st.items, { category: 'bogus' }).length, 3);
});

/* ---------- snippets ---------- */
test('snippet CRUD, validation, cap, variable expansion', () => {
  const st = S();
  assert.equal(core.upsertSnippet(st, { title: '', text: 'x' }).ok, false);
  const r = core.upsertSnippet(st, { title: 'Greet', text: 'Hi {{date}} {{time}} {{clipboard}}', category: 'work' });
  assert.ok(r.ok);
  const id = r.snippet.id;
  const r2 = core.upsertSnippet(st, { id, title: 'Greet 2', text: 'Yo', category: 'bogus' });
  assert.ok(r2.ok); assert.equal(st.snippets.length, 1);
  assert.equal(st.snippets[0].title, 'Greet 2');
  assert.equal(st.snippets[0].category, 'personal');
  const expanded = core.expandSnippet('{{date}} {{time}} {{datetime}} {{clipboard}} {{unknown}}',
    { clipboard: 'CLIP' }, new Date(2026, 0, 2, 3, 4).getTime());
  assert.equal(expanded, '2026-01-02 03:04 2026-01-02 03:04 CLIP {{unknown}}');
  assert.ok(core.deleteSnippet(st, id));
  assert.equal(core.deleteSnippet(st, id), null);
});

/* ---------- transforms ---------- */
test('transforms: case and slug family', () => {
  const t = (n, s) => core.applyTransform(n, s).value;
  assert.equal(t('upper', 'aBc'), 'ABC');
  assert.equal(t('title', 'hello wide-world'), 'Hello Wide-World');
  assert.equal(t('sentence', 'hello. how are you? fine'), 'Hello. How are you? Fine');
  assert.equal(t('slugify', 'Héllo, Wide World! 2026'), 'hello-wide-world-2026');
  assert.equal(t('snakeCase', 'Hello Wide World'), 'hello_wide_world');
  assert.equal(t('camelCase', 'hello wide world'), 'helloWideWorld');
  assert.equal(t('pascalCase', 'hello wide'), 'HelloWide');
  assert.equal(t('kebabCase', 'Hello Wide'), 'hello-wide');
});
test('transforms: lines', () => {
  const t = (n, s) => core.applyTransform(n, s).value;
  assert.equal(t('sortLines', 'b\na\nc'), 'a\nb\nc');
  assert.equal(t('dedupeLines', 'a\nb\na'), 'a\nb');
  assert.equal(t('removeBlankLines', 'a\n\n  \nb'), 'a\nb');
  assert.equal(t('reverseLines', 'a\nb'), 'b\na');
  assert.equal(t('bulletList', '- a\nb'), '• a\n• b');
  assert.equal(t('numberedList', '1. a\nb'), '1. a\n2. b');
  assert.equal(t('collapseSpaces', 'a   b\t c'), 'a b c');
});
test('transforms: extract / strip / digits', () => {
  const t = (n, s) => core.applyTransform(n, s).value;
  assert.equal(t('extractUrls', 'see https://a.com/x and http://b.org.'), 'https://a.com/x\nhttp://b.org');
  assert.equal(t('extractEmails', 'mail a@b.com or c@d.org!'), 'a@b.com\nc@d.org');
  assert.equal(t('extractNumbers', 'a1 b-2.5 c'), '1\n-2.5');
  assert.equal(t('stripHtml', '<p>Hi &amp; <b>bye</b></p><script>alert(1)</script>'), 'Hi & bye');
  assert.equal(t('onlyDigits', 'a1b2-3'), '123');
  assert.equal(t('removeDigits', 'a1b2'), 'ab');
});
test('transforms: json/base64/url with honest errors + unicode round-trip', () => {
  const t = (n, s) => core.applyTransform(n, s);
  assert.equal(t('jsonPretty', '{"a":1}').value, '{\n  "a": 1\n}');
  assert.equal(t('jsonPretty', 'not json').ok, false);
  assert.equal(t('jsonMinify', '{ "a" : 1 }').value, '{"a":1}');
  const uni = 'سلام 🌍 café';
  assert.equal(t('base64Decode', t('base64Encode', uni).value).value, uni);
  assert.equal(t('base64Decode', '!!!').ok, false);
  assert.equal(t('urlDecode', t('urlEncode', 'a b&c=d').value).value, 'a b&c=d');
  assert.equal(t('urlDecode', '%E0%A4%A').ok, false);
  assert.equal(t('nope', 'x').ok, false);
  assert.equal(core.applyTransform('upper', null).ok, false);
  assert.equal(core.applyTransform('upper', 'x'.repeat(600000)).ok, false);
});
test('textStats', () => {
  const s = core.textStats('Hello world.\nSecond line here!');
  assert.equal(s.words, 5); assert.equal(s.lines, 2); assert.equal(s.sentences, 2);
  assert.deepEqual(core.textStats(''), { characters: 0, charactersNoSpaces: 0, words: 0, lines: 0, sentences: 0, readingMinutes: 0 });
});

/* ---------- stats ---------- */
test('computeStats counts', () => {
  const st = S(); const now = Date.now();
  add(st, 'hello', now); add(st, 'https://example.com', now - 3 * 86400000);
  core.togglePin(st, st.items[0].id);
  core.upsertSnippet(st, { title: 't', text: 'x' });
  const s = core.computeStats(st, now);
  assert.equal(s.total, 2); assert.equal(s.pinned, 1); assert.equal(s.addedToday, 1);
  assert.equal(s.snippets, 1); assert.equal(s.byCategory.url, 1);
  assert.ok(s.capacityUsedPercent >= 0 && s.capacityUsedPercent <= 100);
});

/* ---------- export / import ---------- */
test('export/import merge round-trip with duplicate skipping', () => {
  const a = S(); add(a, 'one', 1000); add(a, 'two', 2000);
  core.upsertSnippet(a, { title: 'S', text: 'body' });
  const json = core.exportData(a);
  const b = S(); add(b, 'one', 500);
  const r = core.importData(b, json, 'merge');
  assert.ok(r.ok); assert.equal(r.added, 1); assert.equal(r.skipped, 1); assert.equal(r.snippets, 1);
  assert.equal(b.items.length, 2);
});
test('import replace swaps everything including settings', () => {
  const a = S({ settings: { maxItems: 50 } }); add(a, 'only', 1000);
  const b = S(); add(b, 'old', 1000);
  const r = core.importData(b, core.exportData(a), 'replace');
  assert.ok(r.ok); assert.equal(b.items.length, 1);
  assert.equal(b.items[0].content, 'only'); assert.equal(b.settings.maxItems, 50);
});
test('import rejects corrupt/foreign/oversize without mutating state', () => {
  const st = S(); add(st, 'keep', 1000);
  for (const bad of ['', 'not json', '{"foo":1}', '[1,2]']) {
    const r = core.importData(st, bad, 'merge');
    assert.equal(r.ok, false);
    assert.equal(st.items.length, 1);
    assert.equal(st.items[0].content, 'keep');
  }
  const savedLimit = core.LIMITS.maxImportBytes;
  try {
    core.LIMITS.maxImportBytes = 10; // exercise the oversize branch cheaply
    assert.equal(core.importData(st, 'x'.repeat(11), 'merge').ok, false);
    assert.equal(st.items[0].content, 'keep');
  } finally { core.LIMITS.maxImportBytes = savedLimit; }
});
test('import strips prototype-pollution and unknown fields', () => {
  const st = S();
  const payload = JSON.stringify({ app: 'ARJO Clip', schema: 1, items: [
    { type: 'text', content: 'safe', '__proto__': { polluted: true }, constructor: 'x', evil: 1 },
  ], snippets: [] });
  const r = core.importData(st, payload, 'merge');
  assert.ok(r.ok);
  assert.equal({}.polluted, undefined);
  assert.equal(st.items[0].evil, undefined);
  assert.equal(Object.getPrototypeOf(st.items[0]), Object.prototype);
});
test('import caps item count', () => {
  const items = Array.from({ length: 6000 }, (_, i) => ({ type: 'text', content: 'bulk-' + i }));
  const st = S({ settings: { maxItems: 2000 } });
  const r = core.importData(st, JSON.stringify({ app: 'ARJO Clip', schema: 1, items, snippets: [] }), 'replace');
  assert.ok(r.ok);
  assert.ok(st.items.length <= 2000);
});

/* ---------- misc helpers ---------- */
test('hashString stable and distinct; preview + relative time', () => {
  assert.equal(core.hashString('abc'), core.hashString('abc'));
  assert.notEqual(core.hashString('abc'), core.hashString('abd'));
  assert.equal(core.previewText({ type: 'text', content: 'a  b\n c' }), 'a b c');
  assert.ok(core.previewText({ type: 'text', content: 'x'.repeat(500) }).endsWith('…'));
  assert.equal(core.previewText({ type: 'image', width: 10, height: 20 }), 'Image 10 × 20');
  const now = 1000000000000;
  assert.equal(core.relativeTime(now, now), 'just now');
  assert.equal(core.relativeTime(now - 5 * 60000, now), '5m ago');
  assert.equal(core.relativeTime(now - 3 * 3600000, now), '3h ago');
  assert.equal(core.relativeTime(now - 2 * 86400000, now), '2d ago');
});

/* ---------- fuzz-ish: random garbage never crashes normalize/transform ---------- */
test('fuzz: random structures and strings are handled', () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const junk = () => {
    const pool = [null, 0, 'x', [], {}, true, 1e9, { content: rnd() }, { type: 'image', content: rnd() }];
    return pool[Math.floor(rnd() * pool.length)];
  };
  for (let i = 0; i < 300; i++) {
    const st = core.normalizeState({ items: Array.from({ length: 20 }, junk), snippets: Array.from({ length: 5 }, junk), settings: junk() });
    assert.ok(st.items.length <= st.settings.maxItems || st.items.every(x => x.pinned));
    const name = Object.keys(core.TRANSFORMS)[Math.floor(rnd() * Object.keys(core.TRANSFORMS).length)];
    const r = core.applyTransform(name, String.fromCharCode(...Array.from({ length: 50 }, () => Math.floor(rnd() * 5000))));
    assert.equal(typeof r.ok, 'boolean');
  }
});
test('stress: 2000 adds with dedupe stay capped and fast enough', () => {
  const st = S({ settings: { maxItems: 2000 } });
  const t0 = Date.now();
  for (let i = 0; i < 3000; i++) add(st, 'stress-' + (i % 2500), 1000 + i);
  assert.ok(st.items.length <= 2000);
  assert.ok(Date.now() - t0 < 5000, 'adds should not be quadratic-slow at this scale');
});

/* ---------- self bug-hunt regressions (2026-12-29) ---------- */
test('regression: future/corrupt timestamps clamped, bidi stripped, no lone surrogate', () => {
  const st = core.normalizeState({ settings: { maxTextLength: 1000 }, items: [
    { type: 'text', content: 'future', createdAt: 9e15, updatedAt: 9e15 },
    { type: 'text', content: 'safe\u202Eevil\u2066x' },
    { type: 'text', content: 'x'.repeat(999) + '\u{1F30D}yyyy' },
  ]});
  const fut = st.items.find(i => i.content === 'future');
  assert.ok(fut.updatedAt <= Date.now() + 60000, 'future timestamp clamped');
  assert.equal(st.items.find(i => i.content.startsWith('safe')).content, 'safeevilx');
  const trunc = st.items.find(i => i.content.startsWith('xxx'));
  assert.ok(!/[\uD800-\uDBFF]$/.test(trunc.content), 'no lone high surrogate');
});
test('regression: unicode word transforms, grapheme reverse, base64 padding', () => {
  const t = (n, s) => core.applyTransform(n, s);
  assert.equal(t('snakeCase', 'café naïve').value, 'café_naïve');
  assert.equal(t('camelCase', 'привет мир').value, 'приветМир');
  assert.equal(t('slugify', 'Héllo World').value, 'hello-world');
  assert.equal(t('reverseText', 'a\u{1F468}\u200D\u{1F469}\u200D\u{1F467}b').value,
    'b\u{1F468}\u200D\u{1F469}\u200D\u{1F467}a');
  assert.equal(t('base64Decode', '====').ok, false);
  assert.equal(t('base64Decode', 'YQ=').ok, false);
  assert.equal(t('base64Decode', 'YQ==').value, 'a');
  assert.equal(t('extractUrls', 'see (https://a.com/x), then https://b.org.').value,
    'https://a.com/x\nhttps://b.org');
});
test('regression: foreign/newer-schema import rejected without wiping state', () => {
  const st = S(); add(st, 'keepme', 1000);
  for (const bad of [JSON.stringify({ items: [] }),
                     JSON.stringify({ app: 'ARJO Clip', schema: 999, items: [] }),
                     JSON.stringify({ app: 'Other', schema: 1, items: [] })]) {
    assert.equal(core.importData(st, bad, 'replace').ok, false);
    assert.equal(st.items.length, 1);
    assert.equal(st.items[0].content, 'keepme');
  }
});
test('regression: import merge honest counts at pinned cap + snippet dedupe', () => {
  const st = S({ settings: { maxItems: 10 } });
  for (let i = 0; i < 10; i++) add(st, 'pin' + i, 1000 + i);
  st.items.forEach(i => { i.pinned = true; });
  const src = S(); add(src, 'new-import', 99999);
  core.upsertSnippet(src, { title: 'S', text: 'body' });
  const json = core.exportData(src);
  const r1 = core.importData(st, json, 'merge');
  assert.equal(r1.added, 0, 'evicted import must not be reported as added');
  assert.equal(r1.skipped, 1);
  assert.equal(r1.snippets, 1);
  const r2 = core.importData(st, json, 'merge');
  assert.equal(r2.snippets, 0, 're-import must not duplicate snippets');
  assert.equal(r2.snippetsSkipped, 1);
  assert.equal(st.snippets.length, 1);
});
test('regression: mergeExternalAdditions keeps local edits, adds captures', () => {
  const base = S(); add(base, 'a', 1000); add(base, 'b', 2000);
  const local = core.normalizeState(JSON.parse(JSON.stringify(base)));
  core.deleteItem(local, local.items.find(i => i.content === 'b').id); // local edit
  core.togglePin(local, local.items[0].id); // local edit on a
  const incoming = core.normalizeState(JSON.parse(JSON.stringify(base)));
  add(incoming, 'captured', 3000); // main-side capture
  core.mergeExternalAdditions(local, base, incoming);
  assert.ok(local.items.some(i => i.content === 'captured'), 'capture merged in');
  assert.ok(!local.items.some(i => i.content === 'b'), 'local delete not resurrected');
  assert.equal(local.items.find(i => i.content === 'a').pinned, true, 'local pin kept');
});

/* ---------- Qwen blockers (2026-12-29 fresh2) ---------- */
test('blocker: pause/resume must not recapture a password copied while paused', () => {
  const gate = core.createCaptureGate();
  const h = (t) => core.hashString('text\n' + t);
  // Capturing normally: first copy captured, unchanged clipboard skipped.
  assert.equal(core.decideCapture(gate, h('hello')), true);
  assert.equal(core.decideCapture(gate, h('hello')), false);
  // User pauses, copies a password (no polls run), then resumes: main
  // baselines the gate with the current clipboard before polling resumes.
  core.seedCaptureGate(gate, h('correct horse battery staple'));
  assert.equal(core.decideCapture(gate, h('correct horse battery staple')), false,
    'password still on clipboard at resume must not be captured');
  assert.equal(core.decideCapture(gate, h('correct horse battery staple')), false);
  // Only content copied after resume is captured.
  assert.equal(core.decideCapture(gate, h('next thing')), true);
  // Clearing the clipboard resets, so a genuine re-copy afterwards captures.
  assert.equal(core.decideCapture(gate, ''), false);
  assert.equal(core.decideCapture(gate, h('correct horse battery staple')), true);
});
test('blocker: startup baseline and failed seeding fail closed', () => {
  const gate = core.createCaptureGate();
  const h = (t) => core.hashString('text\n' + t);
  core.seedCaptureGate(gate, h('pre-existing')); // launch baseline
  assert.equal(core.decideCapture(gate, h('pre-existing')), false);
  assert.equal(core.decideCapture(gate, h('copied after launch')), true);
  // Clipboard unreadable at resume: nothing captures until a poll baselines.
  core.markBaselinePending(gate);
  assert.equal(core.decideCapture(gate, h('password copied while paused')), false,
    'first readable poll baselines instead of capturing');
  assert.equal(core.decideCapture(gate, h('password copied while paused')), false);
  assert.equal(core.decideCapture(gate, h('genuinely new')), true);
  // Empty clipboard at resume: next genuine copy captures normally.
  core.seedCaptureGate(gate, '');
  assert.equal(core.decideCapture(gate, h('genuinely new')), true);
});
test('capture gate: copy-back suppress skips once, genuine re-copy captures', () => {
  const gate = core.createCaptureGate();
  const h = (t) => core.hashString('text\n' + t);
  gate.suppressHash = h('mine'); gate.lastHash = h('mine'); // copy-back write
  assert.equal(core.decideCapture(gate, h('mine')), false);
  assert.equal(core.decideCapture(gate, h('other')), true);
  assert.equal(core.decideCapture(gate, h('mine')), true, 'later genuine copy captured');
});
test('blocker: >20MiB history exports and re-imports (own export round-trip)', () => {
  const big = 'x'.repeat(500000);
  const a = S({ settings: { maxItems: 300, maxTextLength: 500000 } });
  for (let i = 0; i < 45; i++) add(a, big.slice(0, 499990) + String(i).padStart(10, '0'), 1000 + i);
  assert.equal(a.items.length, 45);
  assert.ok(core.estimateStateBytes(a) > 20 * 1024 * 1024, 'history exceeds old 20MiB cap');
  const json = core.exportData(a);
  assert.ok(Buffer.byteLength(json) > 20 * 1024 * 1024);
  assert.ok(Buffer.byteLength(json) < core.LIMITS.maxImportBytes,
    'own export stays under the import cap');
  const b = S();
  const r = core.importData(b, json, 'replace');
  assert.equal(r.ok, true, 'own >20MiB export must re-import');
  assert.equal(b.items.length, 45);
  assert.ok(core.LIMITS.maxImportBytes > core.LIMITS.maxHistoryBytes,
    'import cap exceeds history budget so exports always round-trip');
});
test('size budget evicts oldest unpinned, never pinned, honest add result', () => {
  const saved = core.LIMITS.maxHistoryBytes;
  try {
    core.LIMITS.maxHistoryBytes = 6000;
    const st = S({ settings: { maxItems: 300, maxTextLength: 500000 } });
    add(st, 'p'.repeat(2000), 1000);
    st.items[0].pinned = true;
    add(st, 'a'.repeat(2000), 2000);
    add(st, 'b'.repeat(2000), 3000); // over budget: oldest unpinned (a) goes
    assert.ok(st.items.some(i => i.content.startsWith('p')), 'pinned kept');
    assert.ok(!st.items.some(i => i.content.startsWith('a')), 'oldest unpinned evicted by size');
    assert.ok(st.items.some(i => i.content.startsWith('b')), 'newest kept');
    assert.ok(core.estimateStateBytes(st) <= 6000);
    // Pinned alone over budget: pinned stay, new unpinned honestly not added.
    core.LIMITS.maxHistoryBytes = 1000;
    const r = add(st, 'c'.repeat(500), 4000);
    assert.equal(r.added, false);
    assert.ok(st.items.some(i => i.content.startsWith('p')), 'pinned never size-evicted');
  } finally { core.LIMITS.maxHistoryBytes = saved; }
});
test('estimateStateBytes counts UTF-8 bytes, not UTF-16 length', () => {
  const ascii = S(); add(ascii, 'x'.repeat(10000), 1000);
  const cjk = S(); add(cjk, '漢'.repeat(10000), 1000);
  assert.ok(core.estimateStateBytes(cjk) > core.estimateStateBytes(ascii) * 2,
    'CJK text estimated at ~3 bytes/char');
});

/* ---------- Qwen blockers fresh3 (2026-12-29) ---------- */
test('blocker B1: lowering maxTextLength never truncates existing/pinned history', () => {
  const st = S({ settings: { maxTextLength: 100000 } });
  const long = 'L'.repeat(50000);
  const pinnedLong = 'P'.repeat(60000);
  add(st, long, 1000); add(st, pinnedLong, 2000);
  st.items.find(i => i.content === pinnedLong).pinned = true;
  // The exact settings-save path: new settings, enforceCap, then the
  // main/renderer normalizeState round-trip that used to truncate.
  st.settings = core.sanitizeSettings({ maxTextLength: 1000 });
  core.enforceCap(st);
  const roundTripped = core.normalizeState(JSON.parse(JSON.stringify(st)));
  assert.equal(roundTripped.settings.maxTextLength, 1000);
  assert.equal(roundTripped.items.find(i => i.content.startsWith('L')).content, long,
    'existing unpinned item kept whole');
  const pin = roundTripped.items.find(i => i.content.startsWith('P'));
  assert.equal(pin.content, pinnedLong, 'pinned item kept whole');
  assert.equal(pin.pinned, true);
  // Raising it again also changes nothing already stored.
  roundTripped.settings = core.sanitizeSettings({ maxTextLength: 500000 });
  const again = core.normalizeState(JSON.parse(JSON.stringify(roundTripped)));
  assert.equal(again.items.find(i => i.content.startsWith('P')).content, pinnedLong);
  // But NEW captures still obey the lowered maximum.
  const st2 = core.normalizeState(JSON.parse(JSON.stringify(st)));
  add(st2, 'N'.repeat(5000), 3000);
  assert.equal(st2.items[0].content.length, 1000, 'new capture truncated to new maximum');
});
test('B1 neighbors: import/undo preserve whole text; absolute cap still applies', () => {
  const src = S({ settings: { maxTextLength: 500000 } });
  add(src, 'I'.repeat(80000), 1000);
  const json = core.exportData(src);
  // Merge into a state whose maximum is far lower: backup kept whole,
  // and a later normalize round-trip still does not truncate it.
  const dst = S({ settings: { maxTextLength: 1000 } });
  assert.equal(core.importData(dst, json, 'merge').added, 1);
  assert.equal(dst.items[0].content.length, 80000);
  assert.equal(core.normalizeState(JSON.parse(JSON.stringify(dst))).items[0].content.length, 80000);
  // Replace-import with a low maximum inside the file itself.
  const lowFile = JSON.stringify({ app: 'ARJO Clip', schema: 1,
    settings: { maxTextLength: 1000 },
    items: [{ type: 'text', content: 'R'.repeat(70000), pinned: true }], snippets: [] });
  const dst2 = S();
  assert.equal(core.importData(dst2, lowFile, 'replace').ok, true);
  assert.equal(dst2.items[0].content.length, 70000);
  assert.equal(dst2.items[0].pinned, true);
  // Undo-restore after lowering restores the item whole.
  const st = S({ settings: { maxTextLength: 100000 } });
  add(st, 'U'.repeat(40000), 1000);
  const removed = core.deleteItem(st, st.items[0].id);
  st.settings = core.sanitizeSettings({ maxTextLength: 1000 });
  assert.equal(core.restoreItem(st, removed).content.length, 40000);
  // Corrupt/oversize existing data is still bounded by the absolute cap.
  const huge = core.normalizeState({ settings: { maxTextLength: 1000 },
    items: [{ type: 'text', content: 'H'.repeat(600000) }] });
  assert.equal(huge.items[0].content.length, core.LIMITS.maxTextMax);
});
test('B1 neighbor: re-copy after lowering does not spawn truncated duplicate', () => {
  const st = S({ settings: { maxTextLength: 100000 } });
  const long = 'abcdef'.repeat(10000);
  add(st, long, 1000); add(st, 'other', 2000);
  st.settings = core.sanitizeSettings({ maxTextLength: 1000 });
  // Poll capture of the same source text now arrives truncated to 1000.
  const r = add(st, long, 3000);
  assert.equal(r.reason, 'duplicate');
  assert.equal(st.items.length, 2, 'no truncated duplicate added');
  assert.equal(st.items[0].content, long, 'full original moved to top');
  // A genuinely different text sharing only a short prefix still captures.
  const r2 = add(st, 'abcdef' + 'z'.repeat(2000), 4000);
  assert.equal(r2.added, true);
});
test('blocker B2: unchanged clipboard image encoded once, not per poll', () => {
  // Simulate main's poll flow with core gate + image cache: fingerprint
  // first, decideCapture before materializing, encode only on cache miss.
  const gate = core.createCaptureGate();
  const cache = core.createImageCache();
  let encodes = 0;
  const poll = (fingerprint, oversize) => {
    const hash = core.imageGateHash(fingerprint);
    if (!core.decideCapture(gate, hash)) return 'skipped';
    const cached = core.lookupImageCache(cache, fingerprint);
    if (cached) return cached.oversize ? 'oversize-cached' : 'reused';
    encodes++; // decode + resize + toDataURL would happen here
    if (oversize) { core.storeImageCache(cache, fingerprint, { oversize: true }); return 'oversize'; }
    core.storeImageCache(cache, fingerprint,
      { content: 'data:image/png;base64,AAA' + fingerprint, width: 10, height: 10 });
    return 'encoded';
  };
  assert.equal(poll('fp-a'), 'encoded');
  for (let i = 0; i < 20; i++) assert.equal(poll('fp-a'), 'skipped');
  assert.equal(encodes, 1, '20 unchanged polls, still one encode');
  assert.equal(poll('fp-b'), 'encoded', 'changed image encodes');
  assert.equal(encodes, 2);
  // Re-copy of the first image after intervening content: gate captures,
  // cache was overwritten by fp-b so it re-encodes exactly once more.
  assert.equal(poll('fp-a'), 'encoded');
  assert.equal(encodes, 3);
  for (let i = 0; i < 5; i++) assert.equal(poll('fp-a'), 'skipped');
  assert.equal(encodes, 3);
  // Oversize image: encoded once, then baselined; never retried per poll.
  assert.equal(poll('fp-big', true), 'oversize');
  assert.equal(encodes, 4);
  for (let i = 0; i < 10; i++) assert.equal(poll('fp-big', true), 'skipped');
  assert.equal(encodes, 4, 'oversize not re-encoded per poll');
});
test('B2 neighbors: baseline/copy-back need no encode; cache priming reuses', () => {
  const gate = core.createCaptureGate();
  const cache = core.createImageCache();
  // Startup/resume baseline with an image present: fingerprint only.
  core.seedCaptureGate(gate, core.imageGateHash('fp-pre'));
  assert.equal(core.decideCapture(gate, core.imageGateHash('fp-pre')), false,
    'pre-existing image not captured');
  assert.equal(core.lookupImageCache(cache, 'fp-pre'), null,
    'baseline did not materialize/encode anything');
  assert.equal(core.decideCapture(gate, core.imageGateHash('fp-new')), true);
  // Copy-back: exact fingerprint suppressed once, cache primed with the
  // stored data URL so a later genuine re-copy reuses it (exact dedupe).
  core.storeImageCache(cache, 'fp-mine',
    { content: 'data:image/png;base64,STORED', width: 800, height: 600 });
  gate.suppressHash = core.imageGateHash('fp-mine');
  gate.lastHash = gate.suppressHash;
  assert.equal(core.decideCapture(gate, core.imageGateHash('fp-mine')), false,
    'own copy-back skipped');
  assert.equal(core.decideCapture(gate, core.imageGateHash('fp-other')), true);
  assert.equal(core.decideCapture(gate, core.imageGateHash('fp-mine')), true,
    'later genuine copy captures');
  const hit = core.lookupImageCache(cache, 'fp-mine');
  assert.equal(hit.content, 'data:image/png;base64,STORED', 'primed entry reused, no re-encode');
  assert.equal(core.lookupImageCache(cache, 'fp-nope'), null);
  assert.equal(core.lookupImageCache(cache, ''), null);
});
