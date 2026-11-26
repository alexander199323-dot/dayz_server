import assert from 'node:assert/strict';
import { reserveConstructionStep, settleConstructionStep } from '../sgc_settlements.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { donor, builder, command, site, expectedMaterials } = JSON.parse(input);

const project = { members: [donor, builder], completed: [] };
assert.ok(expectedMaterials.length);
const request = {
  id: command.id, slot: builder, step: { ...site, kind: 'headquarters' }, expectedMaterials,
};
const checkpoint = JSON.parse(JSON.stringify(reserveConstructionStep(project, request)));
const next = settleConstructionStep(checkpoint, command, Date.now());
assert.equal(next.pendingPlacement, null);
assert.equal(next.completed.length, 1);
const record = next.completed[0];
const plates = record.materialsUsed.find(material => material.classname === 'MetalPlate');
const requiredPlates = expectedMaterials.find(material => material.ClassName === 'MetalPlate');
assert.ok(requiredPlates && plates);
assert.equal(plates.fromGround, requiredPlates.Amount);
const restored = JSON.parse(JSON.stringify(next));
assert.equal(settleConstructionStep(restored, command, Date.now()), restored);
console.log(JSON.stringify({
  case: 'headquarters_material_proof', receipt: record.id, builder, materials: record.materialsUsed,
}));
