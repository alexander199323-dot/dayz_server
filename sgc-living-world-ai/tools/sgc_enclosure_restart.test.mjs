import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyEnclosureRestart } from './fixtures/verify_sgc_enclosure_restart.mjs';

const types = [
  ...Array(4).fill('BSBB_FOUND4_T1'), ...Array(7).fill('BSBB_WALL4_PLK'),
  'BSBB_WALLDOOR_PLK', 'BSBB_DOOR1_T1', ...Array(4).fill('BSBB_FLATROOF4_T1'),
];
const hash = 'a'.repeat(64);
const proof = {
  Case: 'settlement-box-cold-storage', Status: 'confirmed', NativePieces: 17,
  FirstPid: 12, ColdPid: 34, FirstStart: '2026-12-15T12:00:00Z', ColdStart: '2026-12-15T12:05:00Z',
  DoorClosed: true, ColdPassageVerified: true, StageSha256: hash,
  StorageHashes: [{ name: 'dynamic_001.001', sha256: hash }],
  RestoreReceipt: 'restore', OpenReceipt: 'open', CloseReceipt: 'close', PassageReceipts: ['arrival', 'entry', 'exit'],
};
const log = (phase, nonce, yaw, health) => [
  ...types.map((type, index) => `20:15:00 SCRIPT : [SgcEnclosurePiece] phase=${phase} index=${index} type=${type} yaw=${yaw} health=${health}`),
  `20:15:00 SCRIPT : [SgcEnclosurePersistence] ${phase} ${nonce} owned_pieces=17`,
].join('\r\n');
const saveLog = log('save', 'save-id', 180, 95);
const coldLog = log('cold', 'cold-id', -180, 95);

test('validates distinct restart and doorway proof with equivalent wrapped yaw', () => {
  assert.deepEqual(verifyEnclosureRestart(proof, saveLog, coldLog),
    { pieces: 17, maximumYawDriftDegrees: 0, maximumHealthDrift: 0 });
});

test('rejects shared process or checkpoint and missing or replayed access receipts', () => {
  for (const invalid of [{ ColdPid: proof.FirstPid }, { ColdStart: proof.FirstStart },
    { DoorClosed: false }, { StorageHashes: [] }, { PassageReceipts: ['arrival', 'entry', 'entry'] },
    { PassageReceipts: 'abc' }]) {
    assert.throws(() => verifyEnclosureRestart({ ...proof, ...invalid }, saveLog, coldLog), /restart and passage/);
  }
  assert.throws(() => verifyEnclosureRestart(proof, saveLog, log('cold', 'save-id', -180, 95)), /distinct/);
});

test('rejects missing pieces and changed classes, yaw or durability', () => {
  assert.throws(() => verifyEnclosureRestart(proof, saveLog, coldLog.replace(/^[^\n]+\n/, '')), /incomplete enclosure/);
  assert.throws(() => verifyEnclosureRestart(proof, saveLog, coldLog.replace(
    'index=0 type=BSBB_FOUND4_T1', 'index=0 type=BSBB_WALL4_PLK')), /incomplete enclosure/);
  assert.throws(() => verifyEnclosureRestart(proof, saveLog, log('cold', 'cold-id', -175, 95)), /changed class, yaw or health/);
  assert.throws(() => verifyEnclosureRestart(proof, saveLog, log('cold', 'cold-id', -180, 94)), /changed class, yaw or health/);
});

test('requires complete piece evidence before the native checkpoint and distinct storage files', () => {
  const lines = coldLog.split('\r\n');
  const last = lines.pop();
  assert.throws(() => verifyEnclosureRestart(proof, saveLog, [last, ...lines].join('\r\n')), /complete checkpoint/);
  assert.throws(() => verifyEnclosureRestart(proof, saveLog,
    [...lines, '[SgcEnclosurePiece] phase=cold index=0 corrupt', last].join('\r\n')), /invalid enclosure evidence/);
  for (const names of [['dynamic_001.001', 'Dynamic_001.001'], ['../dynamic_001.001']]) {
    const StorageHashes = names.map(name => ({ name, sha256: hash }));
    assert.throws(() => verifyEnclosureRestart({ ...proof, StorageHashes }, saveLog, coldLog), /restart and passage/);
  }
});
