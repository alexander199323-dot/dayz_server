import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { materialExpedition, nextExpeditionStep, recordExpeditionStep, rememberWaypointFailure } from '../sgc_expeditions.mjs';

const position = npc => ({ x: npc.pos_x, z: npc.pos_z });
const key = point => point.x + ':' + point.z;

function assertActor(start, snapshot) {
  const npc = snapshot?.npc;
  if (!npc?.alive || !npc.spawned || npc.fighting || npc.bleeding || npc.unconscious || npc.in_vehicle
    || !npc.name || !npc.classname || !npc.sgc_team || ![npc.pos_x, npc.pos_z].every(Number.isFinite)
    || (start && (npc.name !== start.name || npc.classname !== start.classname || npc.sgc_team !== start.sgc_team))) {
    throw new Error('Route proof requires the same healthy on-foot fixture survivor.');
  }
  return npc;
}

function record(expedition, expected, observation, actor, now) {
  const { waypoint, snapshot } = observation;
  const npc = assertActor(actor, snapshot);
  const { command } = snapshot;
  if (!command?.id?.startsWith('sgc-world-resource-fixture-') || waypoint?.searchKey !== expected.searchKey
    || ![waypoint.x, waypoint.z].every(Number.isFinite)
    || Math.hypot(waypoint.x - expected.x, waypoint.z - expected.z) > 0.000001) {
    throw new Error('The saved route receipt does not match the planned native move.');
  }
  const pending = { id: command.id, goal: 'seek_base_material', site: { ...expected, action: 'move_to' }, searchKey: expected.searchKey };
  return recordExpeditionStep(expedition, pending, command, npc, now);
}

export function verifyRouteRecovery({ start, blockedBuilding, alternateBuilding, failure, arrival }) {
  const actor = assertActor(null, start);
  const origin = position(actor);
  const buildings = [blockedBuilding, alternateBuilding];
  if (!buildings.every(point => [point?.x, point?.z].every(Number.isFinite)) || key(blockedBuilding) === key(alternateBuilding)) {
    throw new Error('Two distinct surveyed building coordinates are required.');
  }
  const now = Date.now();
  const expedition = materialExpedition(null, ['Paper']);
  const supplyArea = [{ ...origin, kind: 'InfectedVillage' }];
  const first = nextExpeditionStep(expedition, origin, supplyArea, buildings, now);
  if (first?.searchKey !== key(blockedBuilding)) throw new Error('The blocked building must be the first planner choice.');
  if (!failure) return first;
  const outcome = record(expedition, first, failure, actor, now);
  if (!['stalled', 'clearance'].includes(outcome)) throw new Error('Expected native clearance refusal or a verified stall.');
  const avoidance = rememberWaypointFailure([], origin, first, failure.snapshot.command.detail, undefined, now);
  const restored = JSON.parse(JSON.stringify(expedition));
  const alternate = nextExpeditionStep(restored, position(failure.snapshot.npc), supplyArea, buildings, now, avoidance);
  if (alternate?.searchKey !== key(alternateBuilding)) throw new Error('The planner did not select the surveyed alternate.');
  if (!arrival) return alternate;
  if (arrival.snapshot?.command?.id === failure.snapshot.command.id
    || record(restored, alternate, arrival, actor, now) !== 'arrived') {
    throw new Error('The alternate has no independent native receipt with observed arrival.');
  }
  return {
    BlockedReceipt: failure.snapshot.command.id,
    BlockedOutcome: outcome,
    AlternateReceipt: arrival.snapshot.command.id,
    AlternateDistanceMetres: Math.hypot(arrival.snapshot.npc.pos_x - alternate.x, arrival.snapshot.npc.pos_z - alternate.z),
    Buildings: restored.checked.map(({ key, outcome }) => ({ key, outcome })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(verifyRouteRecovery(JSON.parse(readFileSync(0, 'utf8')))));
}
