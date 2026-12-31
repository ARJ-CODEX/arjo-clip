# ARJO Clip

Offline clipboard manager for Linux. ARJO Clip keeps a searchable local
history of everything you copy — text and images — and adds snippets,
formatting transforms, categories, statistics, and JSON backup. Nothing
leaves your device: no accounts, no analytics, no network requests.

![ARJO Clip icon](assets/icon-256.png)

## Features

- **Clipboard history** — automatic capture of copied text and images
  (poll interval configurable, capture pausable at any time; content
  already on the clipboard at startup or on resume is never captured).
- **Pin / favorite** — pinned items are never removed automatically.
- **Search, filter, sort** — full-text search, category chips (text, links,
  email, code, numbers, colors, file paths, images, plus your own work /
  personal / important / later labels), pinned-only filter, five sort orders.
- **Copy back** with one click or `Ctrl+1`…`Ctrl+9`; delete with Undo;
  clear history with an option to keep pinned items.
- **Snippets** — reusable text with live `{{date}}`, `{{time}}`,
  `{{datetime}}` and `{{clipboard}}` variables.
- **Transform studio** — 30+ offline formatting tools: case conversion,
  slug/snake/camel/kebab, line sorting and de-duplication, link/email/number
  extraction, HTML stripping, JSON pretty/minify, Base64 and URL
  encode/decode, bullet/numbered/quote lists, and more.
- **Stats** — totals, pinned count, added today, characters stored,
  copy-backs, capacity use, and a per-category breakdown.
- **Settings** — maximum items, poll interval, maximum text length, image
  capture, duplicate merging, keep-pinned-on-clear, pause capture.
- **Export / import JSON** — merge into your history or replace it;
  imported files are validated and size-capped before anything is added.
- **Guide** built into the app, plus [GUIDE.md](GUIDE.md) in this repository.

## Privacy

History, snippets and settings live in one local file in your user data
folder, written atomically with owner-only permissions and a backup copy
for crash/corruption recovery. The three round links in the app open in
your browser only when you click them.

## Run from source

```sh
npm install
npm start
```

## Tests

```sh
npm test          # core logic test suite (node:test)
npm run test:smoke  # real Electron launch under Xvfb + layout/overflow checks
npm run icons     # regenerate icons
```

## Build Linux packages

```sh
npm run dist:linux   # AppImage + .deb via electron-builder
```

## License

Proprietary — see [LICENSE](LICENSE). © A.R.J
