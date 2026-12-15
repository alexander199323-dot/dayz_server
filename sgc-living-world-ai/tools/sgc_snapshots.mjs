import { readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

function snapshotEpoch(written, uptime) {
  if (!Number.isFinite(written) || !Number.isFinite(uptime) || uptime < 0) return null;
  const epoch = written - uptime * 1000;
  return Number.isFinite(epoch) && epoch >= 0 ? epoch : null;
}

export function bridgeSessionOf(snapshot) {
  const session = snapshot?.sgc_session;
  return typeof session === 'string' && session.length <= 64 && /^\d+(?:-\d+){7}$/.test(session)
    ? session : null;
}

export function newestTaggedAnchor(entries, now, maxAgeMs) {
  let newest = null;
  for (const entry of entries) {
    if (!entry || !Number.isFinite(entry.written) || entry.written > now || now - entry.written >= maxAgeMs
      || !bridgeSessionOf(entry.snapshot)) continue;
    if (!newest || entry.written > newest.written) newest = entry;
  }
  return newest;
}

export function rosterSnapshotState(entry, serverClock, now = Date.now()) {
  const serverEpoch = typeof serverClock === 'number' ? serverClock : serverClock?.epoch;
  const serverSession = typeof serverClock === 'object' ? serverClock?.session : undefined;
  if (entry === null) return 'missing';
  if (!entry || !Number.isFinite(serverEpoch) || !Number.isFinite(now)
    || serverEpoch < 0 || entry.written > now) return 'hold';

  const observedEpoch = snapshotEpoch(entry.written, entry.snapshot?.uptime);
  if (observedEpoch === null) return 'hold';
  if (serverSession) {
    if (entry.snapshot.sgc_session !== serverSession) return 'previous';
    return now - entry.written < 8000 ? 'current' : 'hold';
  }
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
      // A file that disappears during a read is not evidence that the slot is unused.
      const file = await stat(path);
      sawUnreadable = true;
      onReadAttempt?.();
      const json = await readFile(path, 'utf8');
      const after = await stat(path);
      if (['mtimeMs', 'ctimeMs', 'size', 'ino', 'dev'].some(key => file[key] !== after[key])) {
        throw new SyntaxError('Survivor snapshot changed during read');
      }
      const snapshot = JSON.parse(json.replace(/^\uFEFF/, ''));
      const alive = snapshot?.npc?.alive;
      const spawned = snapshot?.npc?.spawned;
      if (![true, false, 0, 1].includes(alive) || ![true, false, 0, 1].includes(spawned)
        || snapshotEpoch(file.mtimeMs, snapshot.uptime) === null
        || (snapshot.sgc_session != null && snapshot.sgc_session !== ''
          && !bridgeSessionOf(snapshot))) {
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
