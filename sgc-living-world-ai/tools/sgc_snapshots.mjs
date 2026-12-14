import { readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export function rosterSnapshotState(entry, serverEpoch, now = Date.now()) {
  if (entry === null) return 'missing';
  if (!entry || !Number.isFinite(serverEpoch) || !Number.isFinite(now)
    || !Number.isFinite(entry.written) || entry.written > now
    || !Number.isFinite(entry.snapshot?.uptime) || entry.snapshot.uptime < 0) return 'hold';

  const observedEpoch = entry.written - entry.snapshot.uptime * 1000;
  if (observedEpoch < serverEpoch - 30000) return 'previous';
  if (observedEpoch > serverEpoch + 30000 || now - entry.written >= 8000) return 'hold';
  return 'current';
}

export function rosterStartAction(slotState, hasNativeSave, preservePriorSurvivor, priorDeceased = false) {
  if (slotState === 'hold' || priorDeceased) return null;
  if (hasNativeSave) return 'sgc_restore_survivor';
  if (slotState === 'previous' || preservePriorSurvivor) return null;
  return 'spawn';
}

export function rosterRecoveryHold(entry, slotState) {
  if (slotState === 'hold') return entry === undefined ? 'snapshot_unreadable' : 'snapshot_unconfirmed';
  if (slotState === 'missing') return null;
  const { npc, command } = entry.snapshot;
  if (slotState === 'current' && ![true, false, 1, 0].includes(npc.spawned)) return 'snapshot_unconfirmed';
  if (npc.spawned && !npc.alive) {
    if (slotState !== 'current') return 'recorded_death_review';
    return npc.health === 0 ? 'recorded_death_review' : 'snapshot_unconfirmed';
  }
  if (slotState === 'current' && npc.alive && !npc.spawned) return 'snapshot_unconfirmed';
  if (slotState !== 'current' || (npc.spawned && npc.alive) || command?.action !== 'sgc_restore_survivor') {
    return null;
  }
  if (command.status === 'failed') return 'restore_refused';
  if (command.status === 'done') return 'restore_body_unconfirmed';
  return 'restore_pending';
}

export function observedSurvivorLifecycle(npc, fresh) {
  if (!fresh) return 'stale';
  if (![true, false, 1, 0].includes(npc.spawned) || ![true, false, 1, 0].includes(npc.alive)) return 'unconfirmed';
  if (npc.spawned && npc.alive) return 'physical';
  if (npc.spawned && !npc.alive && npc.health === 0) return 'engine_reported_dead';
  if (!npc.spawned && !npc.alive) return 'unspawned';
  return 'unconfirmed';
}

export function currentSurvivorDeath(entry, serverEpoch, now = Date.now()) {
  return rosterSnapshotState(entry, serverEpoch, now) === 'current'
    && observedSurvivorLifecycle(entry.snapshot.npc, true) === 'engine_reported_dead';
}

export function deathReplacementDue(slot, entry, serverEpoch, deaths, now = Date.now()) {
  if (!currentSurvivorDeath(entry, serverEpoch, now)) {
    deaths.delete(slot);
    return false;
  }
  if (!deaths.has(slot)) {
    deaths.set(slot, now);
    return false;
  }
  if (now - deaths.get(slot) < 180000) return false;
  deaths.set(slot, now);
  return true;
}

export async function readSurvivorSnapshot(path, wait = delay, onReadAttempt) {
  let sawUnreadable = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Read the timestamp first so a rewrite cannot make older content look newer.
      const file = await stat(path);
      onReadAttempt?.();
      const json = await readFile(path, 'utf8');
      const snapshot = JSON.parse(json.replace(/^\uFEFF/, ''));
      const alive = snapshot?.npc?.alive;
      const spawned = snapshot?.npc?.spawned;
      if (![true, false, 0, 1].includes(alive) || ![true, false, 0, 1].includes(spawned)
        || !Number.isFinite(snapshot.uptime) || snapshot.uptime < 0) {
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
