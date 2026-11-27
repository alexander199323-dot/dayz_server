import { readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export async function readSurvivorSnapshot(path, wait = delay) {
  let sawUnreadable = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const [json, file] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
      const snapshot = JSON.parse(json);
      const alive = snapshot?.npc?.alive;
      if ((typeof alive !== 'boolean' && alive !== 0 && alive !== 1) || !Number.isFinite(snapshot.uptime)) {
        throw new SyntaxError('Incomplete survivor snapshot');
      }
      return { snapshot, written: file.mtimeMs };
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (attempt) return sawUnreadable ? undefined : null;
      } else {
        if (attempt || !(error instanceof SyntaxError || ['EBUSY', 'EPERM', 'EACCES'].includes(error.code))) return undefined;
        sawUnreadable = true;
      }
      await wait(40);
    }
  }
}
