import assert from 'node:assert/strict';
import test from 'node:test';
import { constructionRouteWaypoint, exteriorWorkWaypoint, fieldRouteStrides, nextExpeditionStep, recordExpeditionRoute, rememberWaypointFailure, routeLeg,
  shouldCountGoalPlanFailure, waypointAvailable } from './sgc_expeditions.mjs';

const origin = { x: 0, z: 0 };

test('switches field patrol to shorter strides after two clearance refusals from the same origin', () => {
  const now = 1000;
  const reason = 'No dry, clear ground near the planned waypoint';
  const first = rememberWaypointFailure([], origin, { x: 90, z: 0 }, reason, undefined, now);
  assert.deepEqual(fieldRouteStrides(first, origin, 90, now), [90]);

  const two = rememberWaypointFailure(first, origin, { x: 0, z: 90 }, reason, undefined, now);
  const strides = fieldRouteStrides(two, origin, 90, now);
  assert.deepEqual(strides.map(stride => Math.round(stride * 10) / 10), [54, 31.5, 90]);
  const destination = { x: 300, z: 0 };
  assert.equal(waypointAvailable(two, origin, routeLeg(origin, destination, 90), now), false);
  assert.equal(waypointAvailable(two, origin, routeLeg(origin, destination, strides[0]), now), true);

  assert.deepEqual(fieldRouteStrides(two, { x: 54, z: 0 }, 90, now), [90]);
  assert.deepEqual(fieldRouteStrides(two, origin, 90, two[1].until), [90]);
});

function recordArrival(records, id, waypoint, now) {
  const pending = { id, goal: 'seek_base_material', routeOrigin: origin,
    site: { ...waypoint, action: 'move_to' } };
  const receipt = { id, action: 'move_to', status: 'done' };
  const npc = { alive: true, spawned: true, unconscious: false, fighting: false, in_vehicle: false,
    bleeding: false, pos_x: waypoint.x, pos_z: waypoint.z, sgc_team: 'sgc-squad-1' };
  return recordExpeditionRoute(records, pending, receipt, npc, now);
}

test('construction retries distinct exterior landings within native staging range', () => {
  const edge = { x: 10, z: 12, outward: { x: 0, z: 1 } };
  const host = { x: 10, z: 10 };
  const now = 1000;
  let avoidance = [];
  for (const [x, z] of [[10, 12.8], [10.6, 12.65], [9.4, 12.65], [10, 12.5]]) {
    const waypoint = exteriorWorkWaypoint(edge, host, avoidance, now);
    assert.deepEqual(waypoint, { x, y: 0, z, exteriorWork: true });
    assert.ok(Math.hypot(x - host.x, z - host.z) <= 2.98);
    avoidance = rememberWaypointFailure(avoidance, host, waypoint,
      'No dry, clear ground near the planned waypoint', null, now);
    assert.ok(waypointAvailable(avoidance, host, waypoint, now));
  }
  assert.equal(exteriorWorkWaypoint(edge, host, avoidance, now), null);
  assert.equal(exteriorWorkWaypoint(edge, { x: 0, z: 0 }, [], now), null);
  assert.deepEqual(exteriorWorkWaypoint(edge, host, avoidance, now + 600000),
    { x: 10, y: 0, z: 12.8, exteriorWork: true });
});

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

test('construction approaches use bounded legs and choose a different waypoint after a stall', () => {
  const destination = { x: 5000, z: 0 };
  const first = constructionRouteWaypoint(origin, destination, [], 1000);
  assert.deepEqual(first, { x: 750, y: 0, z: 0 });

  let current = origin;
  let legs = 0;
  while (Math.hypot(destination.x - current.x, destination.z - current.z) > 1 && legs < 10) {
    const waypoint = constructionRouteWaypoint(current, destination, [], 1000 + legs);
    assert.ok(waypoint);
    assert.ok(Math.hypot(waypoint.x - current.x, waypoint.z - current.z) <= 750);
    current = waypoint;
    legs++;
  }
  assert.deepEqual(current, { x: destination.x, y: 0, z: destination.z });

  const failed = rememberWaypointFailure([], origin, first, '45s ohne Fortschritt, dist=750', undefined, 1000);
  const alternate = constructionRouteWaypoint(origin, destination, failed, 1100);
  assert.notDeepEqual(alternate, first);
  assert.ok(Math.hypot(alternate.x - origin.x, alternate.z - origin.z) <= 750);
  assert.ok(alternate.x > origin.x);

  const second = constructionRouteWaypoint(first, destination, [], 1200);
  assert.ok(Math.hypot(second.x - first.x, second.z - first.z) <= 750);
  assert.ok(Math.hypot(destination.x - second.x, destination.z - second.z)
    < Math.hypot(destination.x - first.x, destination.z - first.z));
});

test('short stalled construction approaches retain a waypoint outside the failure exclusion', () => {
  for (const remaining of [15.8355, 5]) {
    const start = { x: 100, z: 200 };
    const destination = { x: start.x + remaining, z: start.z };
    const first = constructionRouteWaypoint(start, destination, [], 1000);
    const failed = rememberWaypointFailure([], start, first, '45s ohne Fortschritt, dist=15.8355', undefined, 1000);
    const retry = constructionRouteWaypoint(start, destination, failed, 1100);

    assert.ok(retry, `a ${remaining} m stalled approach should have a recovery waypoint`);
    assert.ok(Math.hypot(retry.x - first.x, retry.z - first.z) > 9);
    assert.ok(Math.hypot(retry.x - start.x, retry.z - start.z) <= 750);

    const failedRetry = rememberWaypointFailure(failed, start, retry, '45s ohne Fortschritt, dist=18', undefined, 1100);
    const secondRetry = constructionRouteWaypoint(start, destination, failedRetry, 1200);
    assert.ok(secondRetry, `a ${remaining} m approach should still have a second recovery waypoint`);
    assert.ok(Math.hypot(secondRetry.x - retry.x, secondRetry.z - retry.z) > 9);

    const failedSecondRetry = rememberWaypointFailure(failedRetry, start, secondRetry,
      '45s ohne Fortschritt, dist=18', undefined, 1200);
    const thirdRetry = constructionRouteWaypoint(start, destination, failedSecondRetry, 1300);
    assert.ok(thirdRetry, `a ${remaining} m approach should keep recovering after both first detours stall`);
    assert.ok(Math.hypot(thirdRetry.x - start.x, thirdRetry.z - start.z) > 30);
    assert.ok(failedSecondRetry.every(point =>
      Math.hypot(thirdRetry.x - point.x, thirdRetry.z - point.z) > 9));
  }
});

test('bold short-route avoidance lasts through the bounded detour sequence', () => {
  const start = { x: 100, z: 200 };
  const destination = { x: start.x + 15.8355, z: start.z };
  const bold = { riskTolerance: 5, traits: { caution: 20 } };
  const cautious = { riskTolerance: 1, traits: { caution: 95 } };
  let avoidance = [];
  const points = [];

  for (let attempt = 0; attempt < 4; attempt++) {
    const now = 1000 + attempt * 45000;
    const waypoint = constructionRouteWaypoint(start, destination, avoidance, now);
    assert.ok(waypoint, `recovery waypoint ${attempt + 1} should remain available`);
    points.push(waypoint);
    avoidance = rememberWaypointFailure(avoidance, start, waypoint, '45s ohne Fortschritt, dist=18', bold, now);
  }

  assert.ok(Math.hypot(points[3].x - start.x, points[3].z - start.z) > 30);
  const boldRetention = rememberWaypointFailure([], start, points[0], '45s ohne Fortschritt, dist=18', bold, 1000)[0].until;
  const cautiousRetention = rememberWaypointFailure([], start, points[0], '45s ohne Fortschritt, dist=18', cautious, 1000)[0].until;
  assert.equal(boldRetention, 1000 + 5 * 60000);
  assert.ok(cautiousRetention > boldRetention);
});

test('recoverable movement failures do not consume the settlement goal budget', () => {
  assert.equal(shouldCountGoalPlanFailure('move_to', 'No dry, clear ground near the planned waypoint'), false);
  assert.equal(shouldCountGoalPlanFailure('move_to', '45s ohne Fortschritt, dist=750'), false);
  assert.equal(shouldCountGoalPlanFailure('move_to', 'Native placement was refused'), true);
  assert.equal(shouldCountGoalPlanFailure('sgc_place_bs_hq', 'No dry, clear ground near the planned waypoint'), true);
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
