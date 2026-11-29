import assert from 'node:assert/strict';
import test from 'node:test';
import { activeHandoffApproach, assignSettlementBuilder, chooseSettlementWorker, constructionProgress, materialHandoffOffers, materialHandoffOpen,
  nextSettlementMaterials, planClanHandoff, reconcileMaterialHandoff,
  reconcileMaterialReservations, recordConstructionReceipt, reserveConstructionStep, reserveMaterial,
  reserveHandoffApproach, reserveMaterialHandoff, settlementOverview, settleConstructionStep, settleHandoffApproach,
  floorSupplyInventory, planSiteSupply, settlementFoundationSite, settlementStage, verifyMaterialHandoff } from './sgc_settlements.mjs';

test('a complete frame bill still stages carried planks to free the blueprint hand', () => {
  const site = { x: 10, z: 20 };
  const stand = { x: 12, y: 1, z: 20 };
  const bill = [{ ClassName: 'WoodenPlank', Amount: 3 }, { ClassName: 'Nail', Amount: 6 }];
  const planks = { classname: 'WoodenPlank', quantity: 3, health: 50, in_hands: 1 };
  const nails = { kind: 'bs_supply', classname: 'Nail', resource_quantity: 6,
    supply_site_x: 10, supply_site_z: 20, ...stand };
  assert.deepEqual(planSiteSupply(bill, [planks], [nails], site, stand, 2.5), { needed: [], haul: planks });
  assert.deepEqual(planSiteSupply(bill, [{ ...planks, in_hands: 0 }], [nails], site, stand, 2.5), { needed: [], haul: null });
  assert.deepEqual(planSiteSupply(bill, [planks], [{ ...nails, kind: 'item' }], site, stand, 2.5),
    { needed: [bill[1]], haul: planks });
});

test('floor supply estimates count only tagged material at the planned tile and within native pickup reach', () => {
  const site = { x: 10, z: 20 };
  const stand = { x: 12, y: 1, z: 20 };
  const carried = { classname: 'WoodenLog', quantity: 1, health: 50 };
  const item = { kind: 'bs_supply', classname: 'WoodenLog', resource_quantity: 2,
    supply_site_x: 10, supply_site_z: 20, x: 12.2, y: 1, z: 20 };
  assert.deepEqual(floorSupplyInventory([carried], [item, { ...item, kind: 'item' },
    { ...item, supply_site_x: 14 }, { ...item, y: 4 }, { ...item, x: 15 },
    { ...item, resource_quantity: 0 }], site, stand, 2.5),
  [carried, { classname: 'WoodenLog', quantity: 2, health: 1 }]);
});

test('outside-territory settlement places and finishes a first floor before selecting a snapped extension', () => {
  const project = { members: ['one'], completed: [] };
  const home = { x: 100, z: 200 };
  const site = settlementFoundationSite(null, [], home, 0);
  assert.deepEqual(site, { x: 104, y: 0, z: 200 });
  assert.equal(settlementFoundationSite(null, [], home, 24), null);
  const request = { id: 'frame', slot: 'one', step: { ...site, kind: 'frame' },
    expectedMaterials: [{ ClassName: 'Nail', Amount: 2 }] };
  assert.equal(reserveConstructionStep(project, request), project);
  const free = { ...project, freeBuild: true };
  assert.equal(settlementStage({ headquarters: null, frames: 0, floors: 0 }, false, true), 'blueprint');
  assert.equal(settlementStage({ headquarters: null, frames: 0, floors: 0 }, true, true), 'frames');
  const pending = JSON.parse(JSON.stringify(reserveConstructionStep(free, request)));
  const command = { id: 'frame', status: 'done', action: 'sgc_place_bs_foundation',
    detail: 'Placed native BSBB_FOUND4_FR at <104, 1, 200>',
    build_pose: { classname: 'BSBB_FOUND4_FR', x: 104, y: 1, z: 200, terrain_min_y: 0.4, terrain_max_y: 0.9 } };
  assert.equal(settleConstructionStep(pending, command, 10).completed.length, 0);
  const materials = [{ classname: 'Nail', quantity: 2, ground_quantity: 0 }];
  const placed = settleConstructionStep(pending, { ...command, materials_used: materials }, 10);
  assert.equal(placed.completed.length, 1);
  assert.equal(placed.pendingPlacement, null);
  assert.deepEqual(placed.layout.nodes.map(node => node.state), ['placed', 'planned', 'planned', 'planned']);
  const extension = { ...request, id: 'next-frame', step: { x: 108, z: 200, kind: 'frame' } };
  assert.equal(reserveConstructionStep(placed, extension), placed);
  assert.equal(settlementStage({ headquarters: null, frames: 1, floors: 0 }, true, true), 'floors');
  const floor = reserveConstructionStep(placed, { ...request, id: 'floor', step: { ...site, kind: 'floor' } });
  const finished = settleConstructionStep(floor, { id: 'floor', status: 'done', action: 'sgc_finish_bs_floor',
    detail: 'Native BS floor upgrade completed', materials_used: materials }, 20);
  assert.equal(constructionProgress(finished).floors.length, 1);
  assert.deepEqual(finished.layout.nodes[0], { id: 'tile-1', site, supports: [], state: 'completed',
    frameReceipt: 'frame', floorReceipt: 'floor', elevation: 1, terrainRange: [0.4, 0.9] });
  const saved = JSON.parse(JSON.stringify(finished));
  const snapped = reserveConstructionStep(saved, extension);
  assert.equal(snapped.pendingPlacement?.id, 'next-frame');
  assert.deepEqual(settlementFoundationSite(null, [], home, 0, saved.layout), { x: 108, y: 1, z: 200 });
  const highReceipt = { ...command, id: 'next-frame', detail: 'Placed native BSBB_FOUND4_FR at <108, 2, 200>',
    build_pose: { ...command.build_pose, x: 108, y: 2 }, materials_used: materials };
  assert.equal(settleConstructionStep(snapped, highReceipt, 30).pendingPlacement.verification, 'required');
  assert.equal(reserveConstructionStep(finished, { ...extension, step: { x: 108, z: 204, kind: 'frame' } }), finished);
  assert.equal(settlementStage({ headquarters: null, frames: 1, floors: 1 }, true, true), 'frames');
  assert.deepEqual(settlementFoundationSite(null, constructionProgress(finished).frames, home, 1), { x: 108, y: 0, z: 200 });
});

test('project view distinguishes missing material reports from registered construction', () => {
  const team = 'sgc-squad-1';
  const agents = [
    { slot: 'one', team, goalPlan: { projectId: team + ':settlement', stage: 'blueprint', missing: ['Paper'] } },
    { slot: 'two', team, goalPlan: { projectId: 'other:settlement', missing: ['Nail'] } },
  ];
  const [project] = settlementOverview(agents);
  assert.equal(project.headquarters, null);
  assert.deepEqual(project.outstandingMaterialTypes, ['Paper']);
  assert.equal(project.members.length, 2);
  agents[0].headquarters = { x: 100, z: 200 };
  agents[1].headquarters = { x: 900, z: 800 };
  assert.equal(settlementOverview(agents)[0].hasConflictingHeadquartersReports, true);
  assert.equal(settlementOverview(agents)[0].headquarters, null);
});

test('a clan with enough aggregate material still shows shortages on the builder carrying the blueprint', () => {
  const inventory = (classname, quantity) => ({ classname, quantity, health: 100 });
  const builder = { slot: 'builder', live: true, inventory: [
    inventory('BSBB_Blueprint', 0), inventory('Nail', 12),
  ] };
  const runner = { slot: 'runner', live: true, inventory: [inventory('Nail', 8), inventory('WoodenPlank', 10)] };
  const state = nextSettlementMaterials({ completed: [] }, [builder, runner],
    { headquarters: [{ ClassName: 'Nail', Amount: 20 }, { ClassName: 'WoodenPlank', Amount: 10 }] });
  assert.equal(state.stage, 'headquarters');
  assert.equal(state.closestToReady, 'builder');
  assert.deepEqual(state.deficits, { Nail: 8, WoodenPlank: 10 });
});

test('handoff verification requires an exact receipt and matching inventory movement on both agents', () => {
  const offer = { from: 'donor', to: 'builder', resource: 'Nail', quantity: 4 };
  const snapshot = (slot, seq, quantity) => ({ slot, seq, uptime: seq * 2, live: true, inventory: [{ classname: 'Nail', quantity }] });
  const recipientCommand = { id: 'previous-recipient-action' };
  const before = { sender: snapshot('donor', 10, 4),
    recipient: { ...snapshot('builder', 10, 3), command: recipientCommand } };
  const after = { sender: { ...snapshot('donor', 11, 0),
    command: { id: 'transfer', action: 'sgc_transfer_clan_material', status: 'done' } },
  recipient: { ...snapshot('builder', 11, 7), command: recipientCommand } };
  assert.equal(verifyMaterialHandoff(offer, 'transfer', before, after), 'confirmed');
  assert.equal(verifyMaterialHandoff(offer, 'old', before, after), 'unconfirmed');
  assert.equal(verifyMaterialHandoff(offer, 'transfer', before, { ...after,
    recipient: { ...snapshot('builder', 11, 3), command: recipientCommand } }), 'unconfirmed');
  assert.equal(verifyMaterialHandoff(offer, 'transfer', before, { ...after,
    recipient: { ...after.recipient, seq: 10 } }), 'unconfirmed');
  assert.equal(verifyMaterialHandoff(offer, 'transfer', before, { ...after,
    recipient: { ...after.recipient, uptime: after.sender.uptime - 0.1 } }), 'unconfirmed');
  assert.equal(verifyMaterialHandoff(offer, 'transfer', before, { ...after,
    recipient: { ...after.recipient, command: { id: 'different-recipient-action' } } }), 'unconfirmed');
});

test('handoff offers cover a real deficit with one whole usable stack and preserve donor needs', () => {
  const recipient = { slot: 'builder', team: 'sgc-squad-1', live: true, position: { x: 100, z: 100 } };
  const donor = { ...recipient, slot: 'helper', position: { x: 101, z: 100 },
    profile: { traits: { loyalty: 85, greed: 20, independence: 20 } },
    inventory: [{ classname: 'Nail', quantity: 4, health: 50 }] };
  assert.deepEqual(materialHandoffOffers(recipient, [donor], { Nail: 5 }), [
    { from: 'helper', to: 'builder', resource: 'Nail', quantity: 4 },
  ]);
  assert.deepEqual(materialHandoffOffers(recipient, [donor], { Nail: 3 }), [
    { from: 'helper', to: 'builder', resource: 'Nail', quantity: 4 },
  ]);
  assert.deepEqual(materialHandoffOffers(recipient, [donor], { Nail: 0 }), []);
  assert.deepEqual(materialHandoffOffers(recipient, [{ ...donor, materialReserve: { Nail: 1 } }], { Nail: 5 }), []);
  assert.deepEqual(materialHandoffOffers(recipient, [{ ...donor, goalPlan: { missing: ['Nail'] } }], { Nail: 5 }), []);
  assert.deepEqual(materialHandoffOffers(recipient, [{ ...donor, team: 'sgc-squad-2' }], { Nail: 5 }), []);
  assert.deepEqual(materialHandoffOffers(recipient, [{ ...donor, profile: {
    traits: { loyalty: 20, greed: 90, independence: 80 },
  } }], { Nail: 5 }), []);
});

test('a durable handoff verifies both inventories after reload and holds uncertain transfers', () => {
  const offer = { from: 'one', to: 'two', resource: 'Paper', quantity: 1 };
  const members = ['one', 'two'];
  const paper = { classname: 'Paper', quantity: 0, health: 50 };
  const start = (slot, inventory) => ({ slot, live: true, inventory, seq: 10 });
  const before = { sender: start('one', [paper]), recipient: start('two', []) };
  const request = { id: 'transfer', offer, before, at: 0 };
  const saved = JSON.parse(JSON.stringify(reserveMaterialHandoff({ members }, request)));
  assert.equal(reserveMaterialHandoff(saved, { ...request, id: 'other' }), saved);
  const after = {
    sender: { ...before.sender, inventory: [], seq: 11, uptime: 21,
      command: { id: request.id, action: 'sgc_transfer_clan_material', status: 'done' } },
    recipient: { ...before.recipient, inventory: [paper], seq: 12, uptime: 22 },
  };
  const late = reconcileMaterialHandoff(saved, { ...after, recipient: before.recipient }, 1);
  assert.equal(late.pendingHandoff.verification, 'required');
  assert.equal(late.handoffs, undefined);
  const reloaded = JSON.parse(JSON.stringify(late));
  const newerSender = { ...after.sender, seq: 12, command: { id: 'urgent-action' } };
  const complete = reconcileMaterialHandoff(reloaded, { ...after, sender: newerSender }, 2);
  assert.equal(complete.pendingHandoff, null);
  assert.deepEqual(complete.handoffs.map(({ resource, quantity }) => [resource, quantity]), [['Paper', 1]]);
  assert.equal(reconcileMaterialHandoff(complete, after, 3), complete);
  assert.equal(materialHandoffOpen(late.pendingHandoff, 24999), true);
  const expired = reconcileMaterialHandoff(reloaded, after, 25000);
  assert.equal(expired.pendingHandoff.verification, 'expired');
  assert.equal(expired.handoffs, undefined);
  assert.equal(materialHandoffOpen(expired.pendingHandoff, 24999), false);
  assert.equal(reconcileMaterialHandoff(expired, after, 25001), expired);
  assert.equal(reconcileMaterialHandoff(saved, { sender: null, recipient: null }, 25000).pendingHandoff.verification, 'expired');
  const refused = reconcileMaterialHandoff(saved, { ...before, sender: { ...before.sender,
    command: { id: request.id, action: 'sgc_transfer_clan_material', status: 'failed', detail: 'No cargo space' },
  } }, 300);
  assert.equal(refused.pendingHandoff, null);
  assert.deepEqual(JSON.parse(JSON.stringify(refused)).handoffFailures, [
    { from: 'one', to: 'two', resource: 'Paper',
      id: 'transfer', at: 300, retryAt: 120300, detail: 'No cargo space' },
  ]);
});

test('an observed clan builder can receive a runner’s stock through one reserved local approach', () => {
  const team = 'sgc-squad-1';
  const projectId = team + ':settlement';
  const tool = 'BSBB_Blueprint';
  const project = { projectId, members: ['runner', 'builder', 'other'], completed: [] };
  const donor = { slot: 'runner', team, live: true, position: { x: 115, y: 5, z: 100 },
    inventory: [{ classname: 'Nail', quantity: 20, health: 100 }], materialReserve: { Nail: 20 },
    profile: { traits: { loyalty: 85, greed: 20, independence: 20 } },
    goalPlan: { projectId, status: 'active', missing: ['Nail', 'Paper'] },
  };
  const recipient = { slot: 'builder', team, live: true, position: { x: 100, y: 5, z: 100 },
    inventory: [{ classname: tool, health: 100 }] };
  const inputs = { donor, recipient, requirements: [{ ClassName: 'Nail', Amount: 20 }], tool, builder: 'builder',
    observed: true, enabled: true, now: 100 };
  const proposal = planClanHandoff(project, inputs);
  assert.deepEqual(proposal.approach, {
    action: 'move_to', text: 'sgc_handoff_approach', target: 'builder', x: 101, y: 0, z: 100,
  });
  assert.deepEqual(proposal.offer, { from: 'runner', to: 'builder', resource: 'Nail', quantity: 20 });
  assert.equal(planClanHandoff(project, { ...inputs, enabled: false }), null);
  assert.equal(planClanHandoff(project, { ...inputs, observed: false }), null);
  assert.equal(planClanHandoff(project, { ...inputs, recipient: { ...recipient, position: { ...recipient.position, y: 8 } } }), null);
  assert.equal(planClanHandoff(project, { ...inputs,
    donor: { ...donor, inventory: [...donor.inventory, recipient.inventory[0]] } }), null);

  const persisted = JSON.parse(JSON.stringify(reserveHandoffApproach(project,
    { ...proposal.offer, id: 'walk', recipientCommand: 'wait' }, inputs.now)));
  assert.equal(activeHandoffApproach(persisted, 101).id, 'walk');
  assert.equal(reserveHandoffApproach(persisted, { from: 'other', to: 'builder', resource: 'Nail', id: 'another' }, 110), persisted);
  assert.equal(planClanHandoff(persisted, { ...inputs, now: 110 }), null);
  assert.equal(activeHandoffApproach(persisted, 35100), null);
  assert.equal(settleHandoffApproach(persisted, { id: 'other', action: 'move_to', status: 'failed' }), persisted);
  assert.equal(settleHandoffApproach(persisted, { id: 'walk', action: 'move_to', status: 'failed' }).handoffApproach, null);
  const afterWalking = planClanHandoff(persisted, { ...inputs, now: 111, donor: { ...donor, position: { x: 101, y: 5, z: 100 } } });
  assert.deepEqual(afterWalking, { offer: proposal.offer, assignedDelivery: true });
  const observing = reserveMaterialHandoff(persisted, { id: 'transfer', offer: afterWalking.offer, at: 111,
    before: { sender: { ...donor, seq: 1 }, recipient: { ...recipient, seq: 1 } },
  });
  assert.equal(observing.handoffApproach, null);
  assert.equal(observing.pendingHandoff.id, 'transfer');
  assert.equal(observing.handoffs, undefined);
  const transferred = reconcileMaterialHandoff(observing, {
    sender: { ...donor, seq: 2, uptime: 40, inventory: [],
      command: { id: 'transfer', action: 'sgc_transfer_clan_material', status: 'done' } },
    recipient: { ...recipient, seq: 3, uptime: 41, inventory: [...recipient.inventory, ...donor.inventory] },
  }, 115);
  assert.equal(transferred.pendingHandoff, null);
  assert.equal(transferred.handoffs[0].quantity, 20);
});

test('clan offers honor willingness and reassign an injured worker without overriding an eligible incumbent', () => {
  const position = { x: 100, z: 200 };
  const member = (slot, build, loyalty) => ({ slot, live: true, position,
    profile: { ratings: { build }, traits: { loyalty, ambition: 50, independence: 50, caution: 70 } } });
  const builder = member('builder', 5, 90);
  const assistant = member('assistant', 3, 80);
  const loner = member('loner', 5, 10);
  const members = [builder, assistant, loner];
  const task = { kind: 'build', position, danger: 20, eligibleSlots: members.map(item => item.slot) };
  const first = chooseSettlementWorker(members, task, null, 100);
  assert.equal(first.slot, 'builder');
  assert.equal(chooseSettlementWorker(members, task, first, 110), first);
  builder.bleeding = true;
  assert.equal(chooseSettlementWorker(members, task, first, 120).slot, 'assistant');
  assistant.declinedUntil = 500;
  assert.equal(chooseSettlementWorker(members, task, first, 130), null);
});

test('a restored claim is held during movement and released only by terminal receipt, death, or expiry', () => {
  const claims = [{ slot: 'one', resource: 'Nail', commandId: 'pickup1', expiresAt: 100 }];
  const state = (id, status, alive = 1) => ({ npc: { alive }, command: { id, status } });
  assert.deepEqual(reconcileMaterialReservations(claims, 'one', state('old', 'done'), 25), claims);
  assert.deepEqual(reconcileMaterialReservations(claims, 'one', state('pickup1', 'running'), 25), claims);
  assert.deepEqual(reconcileMaterialReservations(claims, 'one', state('pickup1', 'failed'), 25), []);
  assert.deepEqual(reconcileMaterialReservations(claims, 'one', state('pickup1', 'running', 0), 25), []);
  assert.deepEqual(reconcileMaterialReservations(claims, 'one', null, 100), []);
});

test('an active builder assignment survives a restart and can be reassigned after injury', () => {
  const position = { x: 100, z: 200 };
  const worker = (slot, build, loyalty, independence = 15) => ({
    slot, live: true, position, profile: {
      ratings: { build }, traits: { loyalty, independence, ambition: 60, caution: 60 },
    },
  });
  const builder = worker('builder', 5, 85);
  const assistant = worker('assistant', 3, 74);
  const independent = worker('independent', 5, 0, 100);
  const outsiders = worker('outsider', 5, 100);
  const members = [builder, assistant, independent, outsiders];
  const project = { members: ['builder', 'assistant', 'independent'], completed: [] };
  const assign = (current, time) => assignSettlementBuilder(current, members, 'headquarters', position, time);
  const restored = JSON.parse(JSON.stringify(assign(project, 100)));
  assert.equal(restored.builderAssignment.slot, 'builder');
  assert.equal(assign(restored, 150), restored);
  builder.bleeding = true;
  const replacement = assign(restored, 200);
  assert.equal(replacement.builderAssignment.slot, 'assistant');
  assert.equal(replacement.builderAssignment.selectedAt, 200);
  assert.deepEqual(replacement.completed, []);
  const pending = { ...restored, pendingPlacement: { id: 'native-operation' } };
  assert.equal(assign(pending, 200), pending);
  assistant.live = false;
  assert.equal(assign(replacement, 250).builderAssignment, null);
});

test('reservations survive serialization, prevent duplicate demand, and become available after expiry', () => {
  const project = { members: ['one', 'two'], missing: { Nail: 20 } };
  let plan = reserveMaterial(project, { slot: 'one', resource: 'Nail', quantity: 15, expiresAt: 50 }, 10);
  plan = reserveMaterial(JSON.parse(JSON.stringify(plan)), { slot: 'two', resource: 'Nail', quantity: 15, expiresAt: 90 }, 20);
  assert.deepEqual(plan.reservations.map(item => item.quantity), [15, 5]);
  const renewed = reserveMaterial(plan, { slot: 'one', resource: 'Nail', quantity: 20, expiresAt: 100 }, 55);
  assert.deepEqual(renewed.reservations.map(item => item.quantity), [5, 15]);
  assert.equal(project.missing.Nail, 20);
});

test('different clan members can advance a restored shared build only with matching receipts', () => {
  const project = { members: ['one', 'two'], completed: [] };
  const details = kind => ({
    headquarters: { action: 'sgc_place_bs_hq', detail: 'Already placed native BSBB_HQ_T1' },
    frame: { action: 'sgc_place_bs_foundation', detail: 'Already placed native BSBB_FOUND4_FR' },
    floor: { action: 'sgc_finish_bs_floor', detail: 'Native BS floor upgrade completed' },
  })[kind];
  const record = (ledger, id, slot, kind, x, status = 'done') => recordConstructionReceipt(ledger,
    { id, slot, step: { kind, x, z: 200 } }, { id, status, ...details(kind) }, 1000);
  assert.equal(record(project, 'floor-first', 'one', 'floor', 104), project);
  assert.equal(record(project, 'failed', 'one', 'headquarters', 100, 'failed'), project);
  const saved = JSON.parse(JSON.stringify(record(project, 'hq', 'one', 'headquarters', 100)));
  assert.equal(record(saved, 'foreign', 'outside', 'frame', 104), saved);
  const framed = record(saved, 'frame', 'two', 'frame', 104);
  assert.equal(record(framed, 'frame-again', 'one', 'frame', 104), framed);
  const floored = record(framed, 'floor', 'one', 'floor', 104);
  assert.deepEqual(floored.completed.map(entry => [entry.kind, entry.slot]), [
    ['headquarters', 'one'], ['frame', 'two'], ['floor', 'one'],
  ]);
  assert.equal(record(floored, 'floor', 'one', 'floor', 104), floored);
  assert.deepEqual(constructionProgress(JSON.parse(JSON.stringify(floored))).frames.map(step => step.slot), ['two']);
});

test('a territory match or misplaced native object cannot advance a settlement', () => {
  const project = { members: ['one'], completed: [] };
  const pending = { id: 'hq', slot: 'one', step: { kind: 'headquarters', x: 100, z: 200 } };
  const receipt = { id: pending.id, action: 'sgc_place_bs_hq', status: 'done' };
  for (const detail of ['Existing native clan territory covers this site', 'Placed native BSBB_HQ_T1 at <101, 10, 200>',
    'Placed native BSBB_FOUND4_FR at <100, 10, 200>', 'Placed native BSBB_HQ_T1 at invalid']) {
    assert.equal(recordConstructionReceipt(project, pending, { ...receipt, detail }, 1), project);
  }
  assert.equal(recordConstructionReceipt(project, pending, { ...receipt, action: 'move_to',
    detail: 'Placed native BSBB_HQ_T1 at <100, 10, 200>' }, 1), project);
  assert.equal(recordConstructionReceipt(project, pending, { ...receipt,
    detail: 'Placed native BSBB_HQ_T1 at <100.100000, 10.000000, 200.000000>' }, 1).completed.length, 1);
});

test('a restored project serializes simultaneous construction and holds uncertain mutations for verification', () => {
  const project = { members: ['one', 'two'], completed: [] };
  const site = { kind: 'headquarters', x: 100, z: 200 };
  const request = { id: 'first', slot: 'one', step: site };
  const restored = JSON.parse(JSON.stringify(reserveConstructionStep(project, request)));
  const other = { id: 'second', slot: 'two', step: site };
  assert.equal(reserveConstructionStep(restored, other), restored);
  assert.equal(settleConstructionStep(restored, { id: 'other', status: 'failed' }, 1), restored);
  const ambiguous = settleConstructionStep(restored, { id: 'first', status: 'failed',
    detail: 'BS reported a position outside the planned grid' }, 1);
  assert.equal(ambiguous.pendingPlacement.verification, 'required');
  assert.equal(reserveConstructionStep(ambiguous, other), ambiguous);
  const denied = settleConstructionStep(restored, { id: 'first', status: 'failed', detail: 'Clan headquarters site is obstructed' }, 1);
  assert.equal(reserveConstructionStep(denied, other).pendingPlacement.slot, 'two');
  const confirmed = settleConstructionStep(restored, { id: 'first', status: 'done', action: 'sgc_place_bs_hq',
    detail: 'Placed native BSBB_HQ_T1 at <100, 10, 200>' }, 1);
  assert.equal(confirmed.pendingPlacement, null);
  assert.equal(confirmed.completed[0].slot, 'one');
  assert.equal(reserveConstructionStep(confirmed, other), confirmed);
});

test('a staged headquarters credits the exact native material bill once and holds missing evidence', () => {
  const project = { members: ['one', 'two'], completed: [] };
  const pending = { id: 'hq-cost', slot: 'two', step: { kind: 'headquarters', x: 100, z: 200 },
    expectedMaterials: [{ ClassName: 'MetalPlate', Amount: 4 }, { ClassName: 'Nail', Amount: 20 }] };
  const restored = JSON.parse(JSON.stringify(reserveConstructionStep(project, pending)));
  const receipt = { id: pending.id, action: 'sgc_place_bs_hq', status: 'done',
    detail: 'Placed native BSBB_HQ_T1 at <100, 10, 200>' };
  const plates = { classname: 'MetalPlate', quantity: 4, ground_quantity: 4 };
  const nails = { classname: 'Nail', quantity: 20, ground_quantity: 0 };
  for (const materials_used of [undefined, [], [plates], [plates, { ...nails, quantity: 19 }], [plates, plates],
    [{ ...plates, ground_quantity: 5 }, nails]]) {
    const held = settleConstructionStep(restored, { ...receipt, materials_used }, 1000);
    assert.equal(held.pendingPlacement.verification, 'required');
    assert.equal(held.completed.length, 0);
  }
  const confirmed = settleConstructionStep(restored, { ...receipt, materials_used: [plates, nails] }, 2000);
  assert.equal(confirmed.pendingPlacement, null);
  assert.deepEqual(confirmed.completed[0].materialsUsed, [
    { classname: 'MetalPlate', quantity: 4, fromGround: 4 },
    { classname: 'Nail', quantity: 20, fromGround: 0 },
  ]);
  assert.equal(settleConstructionStep(confirmed, receipt, 3000), confirmed);
});
