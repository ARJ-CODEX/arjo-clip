'use strict';
/* ARJO Clip state-file storage (main process only, plain Node).
 *
 * The state file is the app's OWN file in the user's data folder, written
 * atomically with owner-only permissions. It must never be rejected for
 * exceeding the import-file size cap: a legitimate history (a few large
 * images, or long texts) easily passes 20 MiB, and skipping the main file
 * for size silently rolled the user back to a stale .bak — or to empty.
 * Size is bounded upstream instead by core's history byte budget
 * (oldest unpinned evicted); pinned items may exceed that budget and are
 * still loaded here, however large the file is. */
const fs = require('fs');
const path = require('path');
const core = require('./core.js');

/* Load main file, falling back to the .bak copy, then to an empty state.
   No size gate: a parseable own-state file is always honoured. */
function loadStateFile(dataFile) {
  for (const candidate of [dataFile, dataFile + '.bak']) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      return core.normalizeState(JSON.parse(raw));
    } catch (_) { /* missing or corrupt: try backup, then start empty */ }
  }
  return core.emptyState();
}

/* Atomic save: tmp file + rename, previous good copy kept as .bak.
   The .bak is refreshed from the previous file whenever it is parseable,
   regardless of size, so the backup never goes stale on a large history;
   a corrupt main file can never overwrite the last good backup.
   Resolves true/false so callers never report a false success. */
async function saveStateFile(dataFile, state) {
  const payload = JSON.stringify({
    schema: core.SCHEMA, items: state.items,
    snippets: state.snippets, settings: state.settings,
  });
  const tmp = dataFile + '.tmp';
  try {
    await fs.promises.mkdir(path.dirname(dataFile), { recursive: true });
    await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
    await fs.promises.chmod(tmp, 0o600).catch(() => {});
    try {
      const prev = await fs.promises.readFile(dataFile, 'utf8');
      JSON.parse(prev); // only a parseable previous file becomes the backup
      await fs.promises.copyFile(dataFile, dataFile + '.bak');
      await fs.promises.chmod(dataFile + '.bak', 0o600).catch(() => {});
    } catch (_) { /* no previous file, or it is corrupt: keep old .bak */ }
    await fs.promises.rename(tmp, dataFile);
    return true;
  } catch (err) {
    console.error('ARJO Clip: save failed:', err.message);
    return false;
  }
}

module.exports = { loadStateFile, saveStateFile };
