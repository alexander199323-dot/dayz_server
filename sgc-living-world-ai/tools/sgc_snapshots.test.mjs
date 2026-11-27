import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readSurvivorSnapshot } from './sgc_snapshots.mjs';

test('an interrupted snapshot is retried without mistaking it for an unused slot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sgc-snapshot-test-'));
  const path = join(dir, 'state_test.json');
  t.after(async () => {
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  const complete = { uptime: 10, npc: { alive: 1 } };
  await writeFile(path, '{"npc":');
  const waits = [];
  const read = await readSurvivorSnapshot(path, async milliseconds => {
    waits.push(milliseconds);
    await writeFile(path, JSON.stringify(complete));
  });
  assert.deepEqual(read.snapshot, complete);
  assert.ok(Number.isFinite(read.written));
  assert.deepEqual(waits, [40]);

  await writeFile(path, JSON.stringify({ uptime: 11, npc: { alive: 0 } }));
  assert.equal((await readSurvivorSnapshot(path)).snapshot.npc.alive, 0);
  await writeFile(path, '{}');
  assert.equal(await readSurvivorSnapshot(path, async () => {}), undefined);
  assert.equal(await readSurvivorSnapshot(path, () => unlink(path)), undefined);
  assert.equal(await readSurvivorSnapshot(path, async () => {}), null);
});
