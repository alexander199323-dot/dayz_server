import assert from 'node:assert/strict';
import { constructionProgress, reserveConstructionStep, settlementAdditionalTarget, settlementAttachmentFields,
  settlementFoundationSite, settlementWallTarget, settleConstructionStep, starterBoxEnclosure, starterBoxEntryStages } from '../sgc_settlements.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { slot, tiles, frameBill, floorBill, rejection, wall, doorway = [], otherWalls = [], roof = [] } = JSON.parse(input);
if (rejection) assert.ok(tiles.length >= 2 && tiles.length <= 4);
else assert.equal(tiles.length, 4);
assert.ok(frameBill.length && floorBill.length);

let project = { members: [slot], completed: [], freeBuild: true };
function accept(kind, site, command, expectedMaterials) {
  assert.ok(expectedMaterials?.length);
  const request = { id: command.id, slot, step: { ...site, kind }, expectedMaterials };
  const pending = reserveConstructionStep(project, request);
  assert.notEqual(pending, project, `The planner did not reserve ${kind}.`);
  const next = settleConstructionStep(JSON.parse(JSON.stringify(pending)), command, Date.now());
  assert.equal(next.pendingPlacement, null, `Native ${kind} receipt did not settle the reservation.`);
  assert.equal(next.completed.at(-1).id, command.id);
  project = next;
}

function nextFoundation() {
  return settlementFoundationSite(null, [], null, 0, project.layout);
}

function acceptTerrainRejection() {
  const { site, command } = rejection;
  const expected = nextFoundation();
  assert.ok(expected && Math.hypot(site.x - expected.x, site.z - expected.z) <= 0.15, 'Wrong native site for the slope rejection.');
  const confirmed = project.completed;
  const nodes = project.layout.nodes.filter(node => node.state === 'completed');
  const pending = reserveConstructionStep(project, { id: command.id, slot, step: { ...expected, kind: 'frame' }, expectedMaterials: frameBill });
  assert.notEqual(pending, project, 'The planner did not reserve the rejected frame.');
  const next = settleConstructionStep(JSON.parse(JSON.stringify(pending)), command, Date.now());
  assert.equal(next.pendingPlacement, null, 'The native rejection could not reconcile.');
  assert.equal(next.layout.rejectedSites?.at(-1)?.receipt, command.id, 'The receipt did not establish a rejected terrain site.');
  assert.deepEqual(next.completed, confirmed, 'The replan changed existing construction receipts.');
  for (const tile of nodes) {
    const retained = next.layout.nodes.find(node => node.id === tile.id);
    assert.deepEqual(retained?.site, tile.site);
    assert.equal(retained?.floorReceipt, tile.floorReceipt);
  }
  project = next;
  assert.ok(nextFoundation(), 'The observed terrain leaves no eligible alternate foundation.');
}

for (const [index, { frame, floor }] of tiles.entries()) {
  if (rejection && index === 2) acceptTerrainRejection();
  const site = project.layout ? nextFoundation() : frame.build_pose;
  assert.ok(site, 'The planner has no eligible foundation for the native receipt.');
  accept('frame', site, frame, frameBill);
  accept('floor', site, floor, floorBill);
}
if (rejection && tiles.length < 4) {
  if (tiles.length === 2) acceptTerrainRejection();
  console.log(JSON.stringify({ nextFoundation: nextFoundation() }));
  process.exit(0);
}

const enclosure = starterBoxEnclosure(project.layout);
const target = settlementWallTarget(project.layout, constructionProgress(project), 'wallFrames');
assert.ok(target, 'The verified floors did not yield a first exterior wall.');
const { host, edge } = target;
const entry = enclosure.perimeter.find(piece => piece.id === enclosure.door.host);
const entryTile = project.layout.nodes.find(tile => tile.id === entry.host);
assert.equal(host.id, project.layout.nodes.find(tile => tile.id === edge.host).floorReceipt);
assert.notEqual(host.id, entryTile.floorReceipt);

function attachmentSite(target) {
  const { host, receiver, male, action } = target;
  return { x: host.x, y: host.nativePose.y, z: host.z, receiver, male, action,
    ...settlementAttachmentFields(target) };
}
const site = attachmentSite(target);
if (wall) {
  accept('wallFrame', site, wall[0].command, wall[0].expectedMaterials);
  const finish = settlementWallTarget(project.layout, constructionProgress(project), 'walls');
  assert.equal(finish.host.id, host.id);
  accept('wall', { ...site, action: finish.action }, wall[1].command, wall[1].expectedMaterials);
}
const stages = Object.keys(starterBoxEntryStages);
assert.ok(doorway.length <= stages.length);
for (const [index, record] of doorway.entries()) {
  const step = settlementAdditionalTarget(project.layout, constructionProgress(project), stages[index]);
  assert.ok(step, 'The reserved entrance has no eligible support for this command.');
  accept(step.kind, attachmentSite(step), record.command, record.expectedMaterials);
}
const nextStep = settlementAdditionalTarget(project.layout, constructionProgress(project), stages[doorway.length]);
assert.ok(otherWalls.length <= 12);
for (const [index, record] of otherWalls.entries()) {
  const stage = index % 2 ? 'walls' : 'wallFrames';
  const step = settlementWallTarget(project.layout, constructionProgress(project), stage);
  assert.ok(step, 'The planner has no remaining wall at this stage.');
  accept(step.kind, attachmentSite(step), record.command, record.expectedMaterials);
}
assert.ok(roof.length <= 8);
for (const [index, record] of roof.entries()) {
  const stage = index % 2 ? 'roofs' : 'roofFrames';
  const step = settlementAdditionalTarget(project.layout, constructionProgress(project), stage);
  assert.ok(step, 'The roof panel has no matching floor and two wall supports.');
  accept(step.kind, attachmentSite(step), record.command, record.expectedMaterials);
}
const finalProgress = constructionProgress(project);
const nextWall = doorway.length === 3 ? settlementWallTarget(project.layout, finalProgress, 'wallFrames')
  ?? settlementWallTarget(project.layout, finalProgress, 'walls') : null;
const nextRoof = settlementAdditionalTarget(project.layout, finalProgress, 'roofFrames')
  ?? settlementAdditionalTarget(project.layout, finalProgress, 'roofs');
console.log(JSON.stringify({
  host: { ...site, classname: host.nativePose.classname }, edge: edge.id, floorReceipt: host.id,
  frameClass: edge.frameClass, finishedClass: edge.finishedClass,
  entrance: { edge: entry.id, ...entryTile.site, y: entryTile.elevation,
    edgeX: entry.x, edgeZ: entry.z, floorReceipt: entryTile.floorReceipt },
  ...(rejection && { slopeRecovery: { rejectedReceipt: rejection.command.id,
    floorReceipts: constructionProgress(project).floors.map(floor => floor.id) } }),
  wallReceipt: finalProgress.walls[0]?.id ?? null,
  doorReceipt: finalProgress.doors[0]?.id ?? null,
  nextEntrance: nextStep && { ...attachmentSite(nextStep), stage: nextStep.stage, classname: nextStep.classname },
  nextWall: nextWall && { ...attachmentSite(nextWall), edge: nextWall.edge, stage: nextWall.stage,
    classname: nextWall.classname, floorClass: nextWall.host.nativePose.classname },
  finishedWalls: finalProgress.walls.map(({ edgeId, id }) => ({ edgeId, id })),
  nextRoof: nextRoof && { ...attachmentSite(nextRoof), approachEdge: nextRoof.approachEdge,
    stage: nextRoof.stage, hostClass: nextRoof.host.nativePose.classname, classname: nextRoof.classname },
  finishedRoofs: finalProgress.roofs.map(({ edgeId, id }) => ({ edgeId, id })),
}));
