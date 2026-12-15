import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentSurvivorDeath, deathReplacementDue, newestTaggedAnchor, observedSurvivorLifecycle, readSurvivorSnapshot,
  rosterRecoveryHold, rosterSnapshotState, rosterStartAction } from './sgc_snapshots.mjs';

test('roster recovery distinguishes previous server snapshots from a stalled or unreadable current slot', () => {
  const epoch = 180000;
  const now = 240000;
  const entry = (written, uptime) => ({ written, snapshot: { uptime, npc: { spawned: 1, alive: 1 } } });
  assert.equal(rosterSnapshotState(entry(239000, 59), epoch, now), 'current');
  assert.equal(rosterSnapshotState(entry(232000, 52), epoch, now), 'hold');
  assert.equal(rosterSnapshotState(entry(150000, 120), epoch, now), 'previous');
  assert.equal(rosterSnapshotState(entry(239000, 120), epoch, now), 'previous');
  assert.equal(rosterSnapshotState(entry(239000, 10), epoch, now), 'hold');
  assert.equal(rosterSnapshotState(entry(240001, 60), epoch, now), 'hold');
  assert.equal(rosterSnapshotState(undefined, epoch, now), 'hold');
  assert.equal(rosterSnapshotState(null, epoch, now), 'missing');
});

test('malformed clocks cannot authenticate a current snapshot', () => {
  const entry = { written: 239000, snapshot: { uptime: 59 } };
  assert.equal(rosterSnapshotState({ ...entry, written: NaN }, 180000, 240000), 'hold');
  assert.equal(rosterSnapshotState({ ...entry, snapshot: { uptime: -1 } }, 180000, 240000), 'hold');
  assert.equal(rosterSnapshotState({ ...entry, snapshot: {} }, 180000, 240000), 'hold');
  assert.equal(rosterSnapshotState(entry, 180000, NaN), 'hold');
  for (const uptime of [240, Number.MAX_VALUE]) {
    const state = rosterSnapshotState({ ...entry, snapshot: { uptime } }, 180000, 240000);
    assert.equal(state, 'hold');
    assert.equal(rosterStartAction(state, true, true), null);
  }
});

test('a session token identifies a previous boot inside the legacy clock tolerance', () => {
  const now = 100000;
  const current = '2026-12-15-22-9-5-41-57';
  const previous = '2026-12-15-22-9-1-38-54';
  const clock = { epoch: 97000, session: current };
  const entry = { written: now - 100, snapshot: { uptime: 4, sgc_session: previous } };
  assert.equal(rosterSnapshotState(entry, clock.epoch, now), 'current');
  assert.equal(rosterSnapshotState(entry, clock, now), 'previous');
  const control = { ...entry, snapshot: { ...entry.snapshot, sgc_session: current } };
  assert.equal(rosterSnapshotState(control, clock, now), 'current');
  assert.equal(rosterSnapshotState(control, clock, now + 8000), 'hold');
});

test('session selection skips future, stale, and malformed anchors', () => {
  const now = 22000;
  const anchor = (written, sgc_session) => ({ written, snapshot: { sgc_session } });
  const older = anchor(now - 200, '2026-12-15-22-9-1-38-54');
  const current = anchor(now - 100, '2026-12-15-22-9-5-41-57');
  const future = anchor(now + 1, '2026-12-15-22-9-6-12-14');
  const malformed = anchor(now, 'bad-session');
  assert.equal(newestTaggedAnchor([future, older, malformed, current], now, 15000), current);
  assert.equal(newestTaggedAnchor([future, malformed, anchor(now - 15000, current.snapshot.sgc_session)], now, 15000), null);
});

test('a prior-session slot with a native save uses the production restore mailbox', () => {
  assert.equal(rosterStartAction('previous', true, true), 'sgc_restore_survivor');
  assert.equal(rosterStartAction('previous', false, false), null);
  assert.equal(rosterStartAction('current', false, true), null);
  assert.equal(rosterStartAction('missing', false, true), null);
  assert.equal(rosterStartAction('hold', true, true), null);
  assert.equal(rosterStartAction('missing', true, false), 'sgc_restore_survivor');
  assert.equal(rosterStartAction('previous', true, true, true), null);
  assert.equal(rosterStartAction('missing', false, false), 'spawn');
});

test('preserves a recorded death and reconciles existing restore receipts', () => {
  const entry = (npc, status) => ({ snapshot: { npc, command: {
    action: 'sgc_restore_survivor', status,
  } } });
  const dead = entry({ spawned: 1, alive: 0, health: 0 }, 'done');
  assert.equal(rosterRecoveryHold(dead, 'current'), 'recorded_death_review');
  assert.equal(rosterRecoveryHold(dead, 'previous'), 'recorded_death_review');
  assert.equal(rosterRecoveryHold(entry({ spawned: 1, alive: 0, health: 1 }, 'done'), 'current'), 'snapshot_unconfirmed');
  assert.equal(rosterRecoveryHold(entry({ spawned: 0, alive: 0 }, 'failed'), 'current'), 'restore_refused');
  assert.equal(rosterRecoveryHold(entry({ spawned: 0, alive: 0 }, 'running'), 'current'), 'restore_pending');
  assert.equal(rosterRecoveryHold(entry({ spawned: 0, alive: 0 }, 'done'), 'current'), 'restore_body_unconfirmed');
  assert.equal(rosterRecoveryHold(entry({ spawned: 0, alive: 0 }, 'failed'), 'previous'), null);
  assert.equal(rosterRecoveryHold(entry({ spawned: 1, alive: 1 }, 'failed'), 'current'), null);
  assert.equal(rosterRecoveryHold(entry({ spawned: 0, alive: 1 }, 'idle'), 'current'), 'snapshot_unconfirmed');
  assert.equal(rosterRecoveryHold(entry({ spawned: '0', alive: 1 }, 'idle'), 'current'), 'snapshot_unconfirmed');
  assert.equal(rosterRecoveryHold(entry({ alive: 1 }, 'idle'), 'current'), 'snapshot_unconfirmed');
  assert.equal(rosterRecoveryHold(undefined, 'hold'), 'snapshot_unreadable');
  assert.equal(rosterRecoveryHold(dead, 'hold'), 'snapshot_unconfirmed');
  assert.equal(rosterRecoveryHold(null, 'missing'), null);
});

test('an interrupted snapshot is retried without mistaking it for an unused slot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sgc-snapshot-test-'));
  const path = join(dir, 'state_test.json');
  t.after(async () => {
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  const complete = { uptime: 10, npc: { alive: 1, spawned: 1 } };
  await writeFile(path, '{"npc":');
  const waits = [];
  let attempts = 0;
  const countAttempt = () => { attempts += 1; };
  const read = await readSurvivorSnapshot(path, async milliseconds => {
    waits.push(milliseconds);
    await writeFile(path, JSON.stringify(complete));
  }, countAttempt);
  assert.deepEqual(read.snapshot, complete);
  assert.ok(Number.isFinite(read.written));
  assert.deepEqual(waits, [40]);
  assert.equal(attempts, 2);

  await writeFile(path, '\uFEFF' + JSON.stringify({ uptime: 11, npc: { alive: 0, spawned: 0 } }));
  assert.equal((await readSurvivorSnapshot(path)).snapshot.npc.alive, 0);
  for (const npc of [{ alive: 1, spawned: '0' }, { alive: 1 }, { alive: 1, spawned: null }]) {
    await writeFile(path, JSON.stringify({ uptime: 11, npc }));
    assert.equal(await readSurvivorSnapshot(path, async () => {}), undefined);
  }
  for (const uptime of [-1, 1e12, Number.MAX_VALUE]) {
    await writeFile(path, JSON.stringify({ ...complete, uptime }));
    assert.equal(await readSurvivorSnapshot(path, async () => {}), undefined);
  }
  await writeFile(path, JSON.stringify(complete));
  let rewritten = false;
  let retried = 0;
  const replacement = { ...complete, uptime: 1000 };
  const replaced = await readSurvivorSnapshot(path, async () => { retried += 1; }, () => {
    if (!rewritten) writeFileSync(path, JSON.stringify(replacement));
    rewritten = true;
  });
  assert.equal(retried, 1);
  assert.deepEqual(replaced.snapshot, replacement);

  await writeFile(path, JSON.stringify(complete));
  assert.equal(await readSurvivorSnapshot(path, async () => {}, () => unlinkSync(path)), undefined);

  await writeFile(path, '{}');
  assert.equal(await readSurvivorSnapshot(path, async () => {}), undefined);
  assert.equal(await readSurvivorSnapshot(path, () => unlink(path)), undefined);
  assert.equal(await readSurvivorSnapshot(path, async () => {}, countAttempt), null);
  assert.equal(attempts, 2);
});

test('distinguishes fresh engine-reported corpses from unavailable and stale survivors', () => {
  const corpse = { spawned: 1, alive: 0, health: 0 };
  assert.equal(observedSurvivorLifecycle(corpse, true), 'engine_reported_dead');
  assert.equal(observedSurvivorLifecycle(corpse, false), 'stale');
  assert.equal(observedSurvivorLifecycle({ spawned: 0, alive: 0, health: 0 }, true), 'unspawned');
  assert.equal(observedSurvivorLifecycle({ spawned: 1, alive: 0, health: 34 }, true), 'unconfirmed');
  assert.equal(observedSurvivorLifecycle({ spawned: 0, alive: 1, health: 100 }, true), 'unconfirmed');
  assert.equal(observedSurvivorLifecycle({ alive: 0, health: 0 }, true), 'unconfirmed');
  assert.equal(observedSurvivorLifecycle({ spawned: 1, alive: 1, health: 100 }, true), 'physical');
});

test('replacement death evidence must be fresh, from this boot, and contain a zero-health spawned body', () => {
  const epoch = 180000;
  const now = 240000;
  const dead = (written, uptime, npc = { spawned: 1, alive: 0, health: 0 }) => ({ written, snapshot: { uptime, npc } });
  assert.equal(currentSurvivorDeath(dead(239000, 59), epoch, now), true);
  assert.equal(currentSurvivorDeath(dead(239000, 120), epoch, now), false);
  assert.equal(currentSurvivorDeath(dead(232000, 52), epoch, now), false);
  assert.equal(currentSurvivorDeath(dead(240001, 60), epoch, now), false);
  assert.equal(currentSurvivorDeath(dead(239000, 59, { spawned: 0, alive: 0, health: 0 }), epoch, now), false);
  assert.equal(currentSurvivorDeath(dead(239000, 59, { spawned: 1, alive: 0, health: 20 }), epoch, now), false);
  assert.equal(currentSurvivorDeath(null, epoch, now), false);
});

test('death replacement retains its three-minute delay and resets when evidence disappears', () => {
  const epoch = 180000;
  const deaths = new Map();
  const dead = now => ({ written: now, snapshot: { uptime: (now - epoch) / 1000, npc: { spawned: 1, alive: 0, health: 0 } } });
  assert.equal(deathReplacementDue('slot', dead(240000), epoch, deaths, 240000), false);
  assert.equal(deathReplacementDue('slot', dead(419999), epoch, deaths, 419999), false);
  assert.equal(deathReplacementDue('slot', dead(420000), epoch, deaths, 420000), true);
  assert.equal(deathReplacementDue('slot', dead(420001), epoch, deaths, 420001), false);
  assert.equal(deathReplacementDue('slot', null, epoch, deaths, 420002), false);
  assert.equal(deathReplacementDue('slot', dead(420003), epoch, deaths, 420003), false);
});
