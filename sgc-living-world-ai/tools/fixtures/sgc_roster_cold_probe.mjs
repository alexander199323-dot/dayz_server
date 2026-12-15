import { stat } from 'node:fs/promises';
import { readSurvivorSnapshot, rosterSnapshotState, rosterStartAction } from '../sgc_snapshots.mjs';

const [anchorPath, priorPath, savePath, unreadablePath] = process.argv.slice(2);
if (!unreadablePath) throw new Error('Expected isolated anchor, prior snapshot, save and unreadable fixture paths.');

const [anchor, prior, save, unreadable] = await Promise.all([
  readSurvivorSnapshot(anchorPath),
  readSurvivorSnapshot(priorPath),
  stat(savePath),
  readSurvivorSnapshot(unreadablePath),
]);
if (!anchor || !prior || unreadable !== undefined || !save.isFile()) {
  throw new Error('The restart fixture lacks its anchor, prior snapshot, native save or unreadable control.');
}
const serverEpoch = anchor.written - anchor.snapshot.uptime * 1000;
const clock = { epoch: serverEpoch, session: anchor.snapshot.sgc_session };
if (rosterSnapshotState(anchor, clock) !== 'current') {
  throw new Error('The current anchor heartbeat is stale.');
}
const priorState = rosterSnapshotState(prior, clock);
const command = rosterStartAction(priorState, true, true);
const noSave = rosterStartAction(priorState, false, true);
const stalled = rosterStartAction(rosterSnapshotState(anchor, clock, anchor.written + 8000), true, true);
const cannotRead = rosterStartAction(rosterSnapshotState(unreadable, clock), true, true);
if (priorState !== 'previous' || command !== 'sgc_restore_survivor' || noSave || stalled || cannotRead) {
  throw new Error('The planner did not safely classify its isolated restart or negative controls.');
}
console.log(JSON.stringify({ priorState, command, noSave, stalled, cannotRead }));
