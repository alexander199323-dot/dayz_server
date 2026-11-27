import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';

export function observerJsonCache(directory, maxAgeMs = 6000) {
  const entries = new Map();
  let watcher;
  try {
    watcher = watch(directory, { persistent: false }, (_, filename) => {
      if (filename) entries.delete(filename);
      else entries.clear();
    });
    watcher.on('error', () => entries.clear());
  } catch {
    // The time limit still refreshes files if directory notifications are unavailable.
  }

  return {
    read(name) {
      const now = performance.now();
      const cached = entries.get(name);
      if (cached?.expiresAt > now) return cached.value;

      const entry = { expiresAt: now + maxAgeMs };
      entry.value = readFile(new URL(name, directory), 'utf8')
        .then(text => JSON.parse(text.replace(/^\uFEFF/, '')))
        .catch(error => {
          if (error.code !== 'ENOENT' && entries.get(name) === entry) entries.delete(name);
          return null;
        });
      entries.set(name, entry);
      return entry.value;
    },
    close() {
      watcher?.close();
      entries.clear();
    },
  };
}
