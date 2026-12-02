import assert from 'node:assert/strict';
import test from 'node:test';
import { nextExpeditionStep, recordExpeditionRoute, routeLeg } from './sgc_expeditions.mjs';

const origin = { x: 0, z: 0 };

function recordArrival(records, id, waypoint, now) {
  const pending = { id, goal: 'seek_base_material', routeOrigin: origin,
    site: { ...waypoint, action: 'move_to' } };
  const receipt = { id, action: 'move_to', status: 'done' };
  const npc = { alive: true, spawned: true, unconscious: false, fighting: false, in_vehicle: false,
    bleeding: false, pos_x: waypoint.x, pos_z: waypoint.z, sgc_team: 'sgc-squad-1' };
  return recordExpeditionRoute(records, pending, receipt, npc, now);
}

test('a replayed route receipt cannot reinforce learning after a newer outcome', () => {
  const waypoint = { x: 0, z: 80 };
  const first = recordArrival([], 'receipt-a', waypoint, 1000);
  const failedPending = { id: 'receipt-b', goal: 'seek_base_material', routeOrigin: origin,
    site: { ...waypoint, action: 'move_to' } };
  const failedReceipt = { id: 'receipt-b', action: 'move_to', status: 'failed', detail: '45s ohne Fortschritt' };
  const npc = { alive: true, spawned: true, unconscious: false, fighting: false, in_vehicle: false,
    bleeding: false, pos_x: 0, pos_z: 0, sgc_team: 'sgc-squad-1' };
  const afterFailure = recordExpeditionRoute(first, failedPending, failedReceipt, npc, 2000);

  assert.equal(afterFailure[0].wins, 1);
  assert.equal(afterFailure[0].losses, 1);
  assert.deepEqual(afterFailure[0].receiptIds, ['receipt-a', 'receipt-b']);
  assert.strictEqual(recordArrival(afterFailure, 'receipt-a', waypoint, 3000), afterFailure);
});

test('interrupted or unavailable navigation receipts cannot update route memory', () => {
  const waypoint = { x: 0, z: 80 };
  const records = recordArrival([], 'baseline-receipt', waypoint, 1000);
  const pending = { id: 'interrupted-receipt', goal: 'seek_base_material', routeOrigin: origin,
    site: { ...waypoint, action: 'move_to' } };
  const receipts = [
    { id: pending.id, action: 'move_to', status: 'done' },
    { id: pending.id, action: 'move_to', status: 'failed', detail: '45s ohne Fortschritt' },
  ];
  const actor = { alive: true, spawned: true, unconscious: false, fighting: false, in_vehicle: false,
    bleeding: false, pos_x: waypoint.x, pos_z: waypoint.z, sgc_team: 'sgc-squad-1' };
  const interruptions = [
    ['dead', { alive: false }],
    ['not spawned', { spawned: false }],
    ['unconscious', { unconscious: true }],
    ['fighting', { fighting: true }],
    ['in a vehicle', { in_vehicle: true }],
    ['bleeding', { bleeding: true }],
  ];

  for (const [state, override] of interruptions) {
    for (const receipt of receipts) {
      assert.strictEqual(recordExpeditionRoute(records, pending, receipt, { ...actor, ...override }, 2000), records,
        `${state} actor must not contribute route experience`);
    }
  }
});

test('the legacy last receipt seeds bounded deduplication history', () => {
  const legacy = [{ key: '0:0:0:20', at: 1000, lastReceipt: 'receipt-a', wins: 1, losses: 0,
    lastOutcome: 'arrived', observedTeam: 'sgc-squad-1' }];
  const replay = recordArrival(legacy, 'receipt-a', { x: 0, z: 80 }, 2000);

  assert.strictEqual(replay, legacy);
});

test('learning-enabled planning prefers a repeatedly successful route over the nearest control route', () => {
  const siteA = { x: 100, z: 0, kind: 'InfectedIndustrial' };
  const siteB = { x: 0, z: 103, kind: 'InfectedIndustrial' };
  const learnedRoute = routeLeg(origin, siteB, 80);
  let experience = [];
  for (let i = 0; i < 3; i++) experience = recordArrival(experience, 'success-' + i, learnedRoute, 1000 + i);

  const control = nextExpeditionStep({ objective: 'Nail', site: null, checked: [] }, origin,
    [siteA, siteB], [], 2000, [], undefined);
  const learned = nextExpeditionStep({ objective: 'Nail', site: null, checked: [] }, origin,
    [siteA, siteB], [], 2000, [], experience);

  assert.deepEqual(control, { x: 80, y: 0, z: 0 });
  assert.deepEqual(learned, { x: 0, y: 0, z: 80 });
});

test('route receipt history remains bounded while unique outcomes continue to accumulate', () => {
  const waypoint = { x: 0, z: 80 };
  let experience = [];
  for (let i = 0; i < 30; i++) experience = recordArrival(experience, 'receipt-' + i, waypoint, 1000 + i);

  assert.equal(experience.length, 1);
  assert.equal(experience[0].wins, 8);
  assert.equal(experience[0].receiptIds.length, 24);
  assert.deepEqual(experience[0].receiptIds, Array.from({ length: 24 }, (_, i) => 'receipt-' + (i + 6)));
});
