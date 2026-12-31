# ARJO Clip — Guide

## How capture works

ARJO Clip checks the system clipboard at the interval set in Settings
(default 800 ms) and stores new text and images in a local history on this
device. Nothing is sent anywhere. Copying the same content again moves it
to the top instead of duplicating it (duplicate merging can be turned off
in Settings). Pause capture any time from the top bar — for example before
copying a password — and resume when you are ready. Whatever is on the
clipboard when you resume (or when the app starts) is not captured; only
content you copy afterwards is stored.

Very large copied images are downscaled to at most 1600 px on the long
side before storing, and newly captured text longer than your configured
maximum is truncated. Lowering that maximum later never truncates items
already in your history — it applies to new captures only, and pinned
items are always kept whole. Total history size is also capped (128 MiB): past that, the
oldest unpinned items are removed first. Pinned items are never removed
automatically.

## History

- **Search** with the search box (`Ctrl+K`); search matches content,
  category, and image dimensions.
- **Filter** by category chips: All, Text, Links, Email, Code, Numbers,
  Colors, Paths, Images, and your own Work / Personal / Important / Later
  labels. Categories are detected automatically and can be changed per item
  with the dropdown on each card.
- **Sort** newest first, pinned first, oldest, largest, or A to Z.
- **Copy** puts the item back on the system clipboard. `Ctrl+1`…`Ctrl+9`
  copy the first nine visible items.
- **Pin** protects an item: pinned items are never removed automatically
  when the history limit is reached (oldest unpinned items go first), and
  they can be kept when clearing.
- **Transform** sends a text item to the Transform studio.
- **Save as snippet** turns an item into a reusable snippet.
- **Delete** removes an item and offers Undo for a few seconds.
- **Clear history** asks for confirmation first.

## Snippets

Save reusable text with a title and category. In snippet text these
variables are replaced with live values when you copy:

| Variable | Replaced with |
| --- | --- |
| `{{date}}` | Today's date, `YYYY-MM-DD` |
| `{{time}}` | Current time, `HH:MM` |
| `{{datetime}}` | Date and time together |
| `{{clipboard}}` | Current clipboard text |

Edit or delete snippets from their cards; search filters by title, text,
and category.

## Transform

Paste text (or use **Use clipboard**), pick a transform, then **Copy
result**, **Save to history**, or **Use as input** to chain transforms.
Available: trim, upper/lower/title/sentence case, collapse spaces, remove
blank lines, sort lines A–Z or Z–A, remove duplicate lines, reverse lines
or text, slugify, snake_case, kebab-case, camelCase, PascalCase, strip
HTML, extract links/emails/numbers, bullet/numbered/quote lists, wrap in
quotes, JSON pretty/minify, Base64 encode/decode, URL encode/decode,
remove digits, only digits. Invalid input (for example non-JSON given to
JSON pretty) shows an error instead of producing garbage. Character, word,
line and reading-time counts update as you type.

## Stats

Totals for history items, pinned items, items added today, snippets, text
vs. image counts, characters stored, copy-backs, capacity use against your
item limit, and a bar breakdown by category.

## Settings

- **Maximum history items** (10–2000, default 300).
- **Clipboard check interval** in milliseconds (250–10000, default 800).
  Shorter feels instant; longer uses less CPU.
- **Maximum text length** for newly captured items (1000–500000, default
  100000). Existing history is never shortened when you lower it.
- **Capture copied images**, **merge duplicates**, **keep pinned when
  clearing**, and **pause capture** toggles.

Out-of-range values are clamped to the nearest valid value.

## Backup

Settings → Backup exports history, snippets and settings as one JSON
file. Import can **merge** (duplicates skipped) or **replace all**.
Imported files are validated item by item and rejected if corrupt or
over the 192 MiB import limit, without changing your existing data.
Exports from this app stay under that limit unless pinned items alone
exceed the history size cap, in which case export warns you.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` | Search history |
| `Ctrl+1`…`Ctrl+9` | Copy 1st…9th visible item |
| `Ctrl+Shift+P` | Pause / resume capture |
| `Ctrl+Shift+V` | Show / hide ARJO Clip (system-wide, when the desktop allows it) |
| `M` | Open / close the menu |
| `Esc` | Close menu or dialog |

## Privacy

History, snippets and settings are stored in one local file in your user
data folder with owner-only permissions, written atomically with a backup
copy so a crash or corrupt file recovers instead of losing everything.
There are no accounts, no analytics and no network requests. The three
round links at the bottom open in your browser only when you click them.

© A.R.J
