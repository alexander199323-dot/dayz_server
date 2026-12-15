import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const pieces = {
  BSBB_FOUND4_T1: 4, BSBB_WALL4_PLK: 7, BSBB_WALLDOOR_PLK: 1, BSBB_DOOR1_T1: 1, BSBB_FLATROOF4_T1: 4,
};
const expectedCount = Object.values(pieces).reduce((sum, count) => sum + count, 0);
const checkpoint = /\[SgcEnclosurePersistence\] (save|cold) (\S+) owned_pieces=(\d+)\s*$/gm;
const pieceLine = /\[SgcEnclosurePiece\] phase=(save|cold) index=(\d+) type=(\w+) yaw=([-+\d.eE]+) health=([-+\d.eE]+)\s*$/gm;
const sha256 = /^[\da-f]{64}$/i;

function collect(log, phase) {
  const reported = [...log.matchAll(checkpoint)];
  if (reported.length !== 1 || reported[0][1] !== phase || Number(reported[0][3]) !== expectedCount) {
    throw new Error(phase + ': expected one complete checkpoint');
  }
  const state = new Map();
  const counts = new Map();
  for (const [, measuredPhase, rawIndex, type, rawYaw, rawHealth] of log.matchAll(pieceLine)) {
    const index = Number(rawIndex);
    const yaw = Number(rawYaw);
    const health = Number(rawHealth);
    if (measuredPhase !== phase || index >= expectedCount || state.has(index) || !Object.hasOwn(pieces, type)
      || !Number.isFinite(yaw) || !Number.isFinite(health) || health <= 0) {
      throw new Error(phase + ': invalid state at index ' + rawIndex);
    }
    state.set(index, { type, yaw, health });
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  if (Object.entries(pieces).some(([type, count]) => counts.get(type) !== count)) {
    throw new Error(phase + ': incomplete enclosure state');
  }
  return { nonce: reported[0][2], state };
}

export function verifyEnclosureRestart(proof, saveLog, coldLog) {
  const starts = [Date.parse(proof.FirstStart), Date.parse(proof.ColdStart)];
  const pids = [proof.FirstPid, proof.ColdPid];
  const passage = Array.isArray(proof.PassageReceipts) ? proof.PassageReceipts : [];
  const receipts = [proof.RestoreReceipt, proof.OpenReceipt, proof.CloseReceipt, ...passage];
  if (proof.Case !== 'settlement-box-cold-storage' || proof.Status !== 'confirmed'
    || proof.NativePieces !== expectedCount || proof.DoorClosed !== true || proof.ColdPassageVerified !== true
    || !pids.every(pid => Number.isSafeInteger(pid) && pid > 0) || pids[0] === pids[1]
    || !starts.every(Number.isFinite) || starts[0] >= starts[1]
    || typeof proof.StageSha256 !== 'string' || !sha256.test(proof.StageSha256)
    || !Array.isArray(proof.StorageHashes) || !proof.StorageHashes.length
    || proof.StorageHashes.some(item => typeof item?.name !== 'string' || !item.name || typeof item.sha256 !== 'string' || !sha256.test(item.sha256))
    || receipts.length !== 6 || new Set(receipts).size !== receipts.length
    || !receipts.every(id => typeof id === 'string' && id.length > 0)) {
    throw new Error('Incomplete native restart and passage evidence');
  }
  const before = collect(saveLog, 'save');
  const after = collect(coldLog, 'cold');
  if (before.nonce === after.nonce) throw new Error('Save and cold checkpoints must be distinct');
  let maximumYawDriftDegrees = 0;
  let maximumHealthDrift = 0;
  for (const [index, original] of before.state) {
    const restored = after.state.get(index);
    const angle = Math.abs(((restored.yaw - original.yaw + 180) % 360 + 360) % 360 - 180);
    const wear = Math.abs(restored.health - original.health);
    if (original.type !== restored.type || !Number.isFinite(angle) || angle > 0.2 || wear > 0.2) {
      throw new Error('Piece ' + index + ' changed class, yaw or health');
    }
    maximumYawDriftDegrees = Math.max(maximumYawDriftDegrees, angle);
    maximumHealthDrift = Math.max(maximumHealthDrift, wear);
  }
  return { pieces: expectedCount, maximumYawDriftDegrees, maximumHealthDrift };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = process.argv.slice(2);
  if (paths.length !== 3) throw new Error('Usage: node verify_sgc_enclosure_restart.mjs <proof.json> <save.log> <cold.log>');
  const [proof, saveLog, coldLog] = await Promise.all(paths.map(async path => {
    const data = await readFile(path);
    return data.toString(data[0] === 255 && data[1] === 254 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  }));
  console.log(JSON.stringify(verifyEnclosureRestart(JSON.parse(proof), saveLog, coldLog)));
}
