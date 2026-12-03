import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { activeHandoffApproach, assignSettlementBuilder, chooseSettlementWorker, constructionProgress, materialHandoffOffers, materialHandoffOpen,
  materialDeficits, nextSettlementMaterials, planClanHandoff, reconcileMaterialHandoff,
  reconcileMaterialReservations, recordConstructionReceipt, reserveConstructionStep, reserveMaterial,
  reserveHandoffApproach, reserveMaterialHandoff, settlementOverview, settleConstructionStep, settleHandoffApproach,
  floorSupplyInventory, planSiteSupply, settlementAdditionalTarget, settlementAttachmentFields,
  settlementFoundationSite, settlementStage, settlementWallTarget, shouldAdvanceSettlementSite,
  starterBoxEnclosure, verifyMaterialHandoff } from './sgc_settlements.mjs';

test('only failed native placement attempts advance the settlement site', () => {
  const project = { freeBuild: true, completed: [] };
  assert.equal(shouldAdvanceSettlementSite(project, 'approach_clan_site'), false);
  assert.equal(shouldAdvanceSettlementSite(project, 'approach_foundation'), false);
  assert.equal(shouldAdvanceSettlementSite(project, 'place_clan_hq'), true);
  assert.equal(shouldAdvanceSettlementSite(project, 'place_clan_foundation'), true);
  assert.equal(shouldAdvanceSettlementSite({ ...project, completed: [{ kind: 'frame' }] },
    'place_clan_foundation'), false);
  assert.equal(shouldAdvanceSettlementSite({ ...project, pendingPlacement: { id: 'pending' } },
    'place_clan_hq'), false);
});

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
  assert.deepEqual(saved.layout.enclosure, starterBoxEnclosure(saved.layout));
  assert.deepEqual(saved.layout.enclosure, placed.layout.enclosure);
  assert.equal(saved.completed.length, 2);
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

test('a native burial moves the starter box around retained floors and preserves blocked coordinates on reload', () => {
  const anchor = { x: 3435.5, z: 4742.4 };
  const sites = [
    anchor, { x: anchor.x + 4, z: anchor.z },
    { x: anchor.x, z: anchor.z + 4 }, { x: anchor.x + 4, z: anchor.z + 4 },
  ];
  const supports = [[], ['tile-1'], ['tile-1'], ['tile-2', 'tile-3']];
  const nodes = sites.map((site, index) => ({ id: 'tile-' + (index + 1), site: { ...site, y: 0 }, supports: supports[index],
    ...(index < 2 ? { state: 'completed', elevation: 26.259233 } : { state: 'planned' }) }));
  const pieces = sites.slice(0, 2).flatMap((site, index) => ['frame', 'floor'].map(kind => ({
    ...site, kind, id: kind + index, nativePose: { ...site, y: 26.259233, terrain_min_y: 25.04, terrain_max_y: 26.08 },
  })));
  const project = { freeBuild: true, members: ['one'], completed: pieces,
    layout: { version: 1, template: 'bs-found4-2x2', nodes } };
  const request = { id: 'blocked', slot: 'one', step: { ...sites[2], kind: 'frame' } };
  const pending = reserveConstructionStep(project, request);
  const command = { id: 'blocked', action: 'sgc_place_bs_foundation', status: 'failed',
    detail: 'BS placement rejected: #STR_BS_REASON_BURIED', materials_used: [], build_pose: {} };
  assert.equal(settleConstructionStep(pending, { ...command, detail: 'BS placement rejected: #STR_BS_REASON_SOMEONE_INSIDE' }, 10)
    .layout, project.layout);
  assert.equal(settleConstructionStep(pending, { ...command, materials_used: [{ classname: 'Nail', quantity: 1 }] }, 10)
    .pendingPlacement.verification, 'required');
  const revised = JSON.parse(JSON.stringify(settleConstructionStep(pending, command, 10)));
  assert.deepEqual(revised.completed, pieces);
  assert.equal(revised.pendingPlacement, null);
  assert.deepEqual(revised.layout.rejectedSites, [{ ...sites[2], receipt: 'blocked', detail: command.detail }]);
  assert.deepEqual(revised.layout.nodes.filter(node => node.state === 'completed').map(node => node.id), ['tile-1', 'tile-2']);
  assert.deepEqual(revised.layout.enclosure, starterBoxEnclosure(revised.layout));
  const alternate = settlementFoundationSite(null, [], null, 0, revised.layout);
  assert.deepEqual(alternate, { x: anchor.x, y: 26.259233, z: anchor.z - 4 });
  assert.equal(reserveConstructionStep(revised, { ...request, id: 'old-site' }), revised);
  const second = reserveConstructionStep(revised, { ...request, id: 'south', step: { ...alternate, kind: 'frame' } });
  assert.equal(second.pendingPlacement.id, 'south');
  const held = settleConstructionStep(second, { ...command, id: 'south', detail: 'BS placement rejected: #STR_BS_REASON_LEGS' }, 20);
  assert.equal(held.layout.foundationBlocked, true);
  assert.equal(held.layout.rejectedSites.length, 2);
  assert.equal(held.pendingPlacement, null);
  assert.deepEqual(held.completed, pieces);
  assert.equal(settlementFoundationSite(null, [], null, 0, held.layout), null);
  assert.equal(nextSettlementMaterials(held, [], { frames: [{ ClassName: 'Nail', Amount: 6 }] }), null);
  assert.equal(reserveConstructionStep(held, { ...request, id: 'retry', step: { ...alternate, kind: 'frame' } }), held);
});

test('the starter-box fixture replays a slope refusal, then checks the complete alternate against native receipts', () => {
  const verifier = fileURLToPath(new URL('./fixtures/verify_sgc_box_wall.mjs', import.meta.url));
  const run = evidence => spawnSync(process.execPath, [verifier], { input: JSON.stringify(evidence), encoding: 'utf8' });
  const bill = [{ ClassName: 'Nail', Amount: 1 }];
  const tile = (x, z, id) => {
    const pose = { x, y: 1, z, terrain_min_y: 0.4, terrain_max_y: 0.9 };
    const base = { status: 'done', materials_used: [{ classname: 'Nail', quantity: 1, ground_quantity: 0 }] };
    return {
      frame: { ...base, id: 'frame-' + id, action: 'sgc_place_bs_foundation',
        detail: `Placed native BSBB_FOUND4_FR at <${x}, 1, ${z}>`, build_pose: { ...pose, classname: 'BSBB_FOUND4_FR' } },
      floor: { ...base, id: 'floor-' + id, action: 'sgc_finish_bs_floor',
        detail: 'Native BS floor upgrade completed', build_pose: { ...pose, classname: 'BSBB_FOUND4_T1' } },
    };
  };
  const tiles = [tile(104, 200, 1), tile(108, 200, 2)];
  const input = { slot: 'one', frameBill: bill, floorBill: bill, tiles,
    rejection: { site: { x: 104, z: 204 }, command: { id: 'burial', action: 'sgc_place_bs_foundation',
      status: 'failed', detail: 'BS placement rejected: #STR_BS_REASON_BURIED', materials_used: [], build_pose: {} } } };
  const requirePlan = evidence => {
    const result = run(evidence);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(requirePlan(input).nextFoundation, { x: 104, y: 1, z: 196 });
  const third = [...tiles, tile(104, 196, 3)];
  assert.deepEqual(requirePlan({ ...input, tiles: third }).nextFoundation, { x: 108, y: 1, z: 196 });
  const full = requirePlan({ ...input, tiles: [...third, tile(108, 196, 4)] });
  assert.deepEqual(full.slopeRecovery, { rejectedReceipt: 'burial', floorReceipts: ['floor-1', 'floor-2', 'floor-3', 'floor-4'] });
  assert.equal(full.entrance.floorReceipt, 'floor-3');
  const unrelated = run({ ...input, rejection: { ...input.rejection,
    command: { ...input.rejection.command, detail: 'BS placement rejected: #STR_BS_REASON_COLLIDES' } } });
  assert.notEqual(unrelated.status, 0);
  assert.match(unrelated.stderr, /did not establish a rejected terrain site/);
  const flat = requirePlan({ slot: 'one', frameBill: bill, floorBill: bill,
    tiles: [...tiles, tile(104, 204, 3), tile(108, 204, 4)] });
  assert.equal(flat.entrance.floorReceipt, 'floor-1');
});

test('starter box reserves one perimeter doorway, four supported roof panels and no interior wall', () => {
  const layout = { template: 'bs-found4-2x2', nodes: Array.from({ length: 4 }, (_, index) => ({
    id: 'tile-' + (index + 1), site: { x: 100 + (index % 2) * 4, z: 200 + Math.floor(index / 2) * 4 },
  })) };
  const plan = starterBoxEnclosure(layout);
  const sides = plan.perimeter.map(edge => edge.id);
  assert.deepEqual(sides, ['tile-1:North', 'tile-1:East', 'tile-2:North', 'tile-2:West',
    'tile-3:South', 'tile-3:East', 'tile-4:South', 'tile-4:West']);
  assert.ok(plan.perimeter.every(edge => [98, 106].includes(edge.x) || [198, 206].includes(edge.z)));
  assert.equal(plan.perimeter.filter(edge => edge.finishedClass === 'BSBB_WALL4_PLK').length, 7);
  assert.deepEqual(plan.door, { host: 'tile-1:North', receiver: 'Door', male: 'Door', finishedClass: 'BSBB_DOOR1_T1' });
  assert.equal(plan.perimeter.find(edge => edge.id === plan.door.host).finishedClass, 'BSBB_WALLDOOR_PLK');
  assert.equal(plan.roof.length, 4);
  for (const panel of plan.roof) {
    assert.equal(panel.supports.length, 2);
    assert.ok(panel.supports.every(support => sides.includes(support) && support.startsWith(panel.tile + ':')));
  }
  assert.deepEqual(plan.cabinet, { tile: 'tile-2', finishedClass: 'BSBB_HQ_T1', optional: true });
  const invalid = structuredClone(layout);
  invalid.nodes[3].site.x += 1;
  assert.equal(starterBoxEnclosure(invalid), null);
});

test('starter box selects the outside north wall and preserves its entrance', () => {
  const floors = Array.from({ length: 4 }, (_, index) => {
    const site = { x: 100 + (index % 2) * 4, z: 200 + Math.floor(index / 2) * 4 };
    return { id: 'floor-' + index, ...site, nativePose: { ...site, y: 2, classname: 'BSBB_FOUND4_T1' } };
  });
  const layout = { template: 'bs-found4-2x2', nodes: floors.map((floor, index) => ({
    id: 'tile-' + (index + 1), state: 'completed', floorReceipt: floor.id, site: { x: floor.x, z: floor.z },
  })) };
  layout.enclosure = starterBoxEnclosure(layout);
  const framePose = { classname: 'BSBB_WALL4_FR', host_classname: 'BSBB_FOUND4_T1',
    x: 104, y: 2, z: 198, host_receiver: 'North', host_male: 'Bottom', host_x: 104, host_y: 2, host_z: 200,
    terrain_min_y: 1, terrain_max_y: 2 };
  const progress = { floors, wallFrames: [{ ...floors[3], nativePose: { ...framePose, x: 104, z: 202 } }] };
  const target = settlementWallTarget(layout, progress, 'wallFrames');
  assert.equal(target.host, floors[1]);
  assert.equal(target.edge.id, 'tile-2:North');
  assert.equal(settlementWallTarget(layout, progress, 'windowFrames'), null);
  assert.equal(settlementWallTarget(layout, progress, 'walls'), null);
  progress.wallFrames.push({ ...floors[1], nativePose: framePose });
  assert.equal(settlementWallTarget(layout, progress, 'walls').host, floors[1]);
  assert.equal(settlementWallTarget(null, progress, 'windowFrames').host, floors[1]);
  assert.equal(settlementWallTarget(layout, { ...progress, floors: floors.slice(0, 3) }, 'wallFrames'), null);
  const offPlane = structuredClone(progress);
  offPlane.floors[1].nativePose.y = 5;
  assert.equal(settlementWallTarget(layout, offPlane, 'wallFrames'), null);
  const project = { layout, members: ['builder'], completed: floors.flatMap(floor => [
    { ...floor, kind: 'frame', id: 'frame-' + floor.id }, { ...floor, kind: 'floor' },
  ]) };
  const request = { slot: 'builder', id: 'wall', expectedMaterials: [{ ClassName: 'Nail', Amount: 6 }],
    step: { ...floors[0], y: 2, kind: 'wallFrame',
    action: target.action, receiver: 'North', male: 'Bottom', bs_edge_x: target.edge.x, bs_edge_z: target.edge.z } };
  assert.equal(reserveConstructionStep(project, request), project);
  const exterior = { ...request, step: { ...request.step, x: target.host.x, z: target.host.z } };
  const pending = reserveConstructionStep(project, exterior);
  assert.equal(pending.pendingPlacement.id, request.id);
  assert.equal(reserveConstructionStep(project, { ...exterior, step: { ...exterior.step, y: 5 } }), project);
  const { x, z } = exterior.step;
  const command = { id: request.id, status: 'done', action: target.action,
    materials_used: [{ classname: 'Nail', quantity: 6, ground_quantity: 6 }],
    detail: `Placed native BSBB_WALL4_FR at <${x}, 2, ${z - 2}>`,
    build_pose: { ...framePose, x, y: 2, z: z - 2, host_x: x, host_z: z, terrain_min_y: 1, terrain_max_y: 2 } };
  const stackedHost = { ...command, build_pose: { ...command.build_pose, host_y: 5 } };
  assert.equal(settleConstructionStep(pending, stackedHost, 2).pendingPlacement.verification, 'required');
  const oppositeEdge = { ...command, detail: `Placed native BSBB_WALL4_FR at <${x}, 2, ${z + 2}>`,
    build_pose: { ...command.build_pose, z: z + 2 } };
  assert.equal(settleConstructionStep(pending, oppositeEdge, 2).pendingPlacement.verification, 'required');
  assert.equal(reserveConstructionStep(project, { ...exterior, step: { ...exterior.step, action: 'sgc_place_bs_wall' } }), project);
  assert.equal(settleConstructionStep(pending, command, 2).completed.length, 9);
});

test('starter box closes the perimeter before covering four panels with two verified supports each', () => {
  const floors = Array.from({ length: 4 }, (_, index) => {
    const site = { x: 100 + (index % 2) * 4, z: 200 + Math.floor(index / 2) * 4 };
    return { id: 'deck-' + index, ...site, kind: 'floor', nativePose: { ...site, y: 2, classname: 'BSBB_FOUND4_T1' } };
  });
  const layout = { template: 'bs-found4-2x2', nodes: floors.map((floor, index) => ({
    id: 'tile-' + (index + 1), state: 'completed', floorReceipt: floor.id, site: { x: floor.x, z: floor.z },
  })) };
  layout.enclosure = starterBoxEnclosure(layout);
  const poseFor = ({ host, edge, receiver, male, roofHeight, roofSupport }, classname) => ({
    classname, x: edge.x, y: roofHeight ?? 2, z: edge.z, terrain_min_y: 1, terrain_max_y: 2,
    host_classname: host.nativePose.classname, host_x: host.x, host_y: host.nativePose.y, host_z: host.z,
    host_receiver: receiver, host_male: male,
    ...(roofSupport && { roof_support: { classname: roofSupport.nativePose.classname, receiver: 'Top', male: roofSupport.male,
      x: roofSupport.x, y: roofSupport.nativePose.y, z: roofSupport.z } }),
  });
  let project = { layout, members: ['builder'], freeBuild: true,
    completed: floors.flatMap(floor => [{ ...floor, kind: 'frame', id: 'frame-' + floor.id }, floor]) };
  const progress = () => constructionProgress(project);
  const firstWall = settlementWallTarget(layout, progress(), 'wallFrames');
  assert.equal(settlementAdditionalTarget(layout, progress(), 'doorwayFrames'), null);
  project.completed.push({ kind: 'wall', id: 'legacy-wall', x: 100, z: 200,
    nativePose: { ...poseFor(firstWall, 'BSBB_WALL4_PLK'), host_x: 100, x: 100 } });
  assert.equal(settlementAdditionalTarget(layout, progress(), 'doorwayFrames'), null);
  project.completed.push({ kind: 'wall', id: 'outside-wall', x: firstWall.host.x, z: firstWall.host.z,
    nativePose: poseFor(firstWall, 'BSBB_WALL4_PLK') });

  const currentStage = () => settlementStage({ frames: 4, floors: 4, wallFrames: 1, walls: 1 }, true, true, layout, progress());
  const bills = { doorwayFrames: [{ ClassName: 'WoodenPlank', Amount: 3 }, { ClassName: 'Nail', Amount: 6 }],
    doorways: [{ ClassName: 'WoodenPlank', Amount: 13 }, { ClassName: 'Nail', Amount: 36 }, { ClassName: 'MetalWire', Amount: 1 }],
    doors: [{ ClassName: 'WoodenPlank', Amount: 8 }, { ClassName: 'Nail', Amount: 20 }, { ClassName: 'MetalWire', Amount: 1 }] };
  function build(stage, work, bill) {
    assert.equal(currentStage(), stage);
    const id = work.edge.id + ':' + stage;
    const request = { id, slot: 'builder', expectedMaterials: bill, step: {
      kind: work.kind, action: work.action, x: work.host.x, y: work.host.nativePose.y, z: work.host.z,
      receiver: work.receiver, male: work.male, ...settlementAttachmentFields(work),
    } };
    assert.equal(reserveConstructionStep(project, { ...request, expectedMaterials: [] }), project);
    assert.equal(reserveConstructionStep(project, { ...request, step: { ...request.step, bs_edge_z: 202 } }), project);
    const pending = JSON.parse(JSON.stringify(reserveConstructionStep(project, request)));
    assert.equal(pending.pendingPlacement.id, id);
    assert.equal(pending.pendingPlacement.step.edgeId, work.edge.id);
    const command = { id, status: 'done', action: work.action, build_pose: poseFor(work, work.classname),
      detail: work.detail ?? (work.kind === 'wall' ? 'Native BS wall upgrade completed'
        : `Placed native ${work.classname} at <${work.edge.x}, ${work.roofHeight ?? 2}, ${work.edge.z}>`),
      materials_used: bill.map(({ ClassName, Amount }) => ({ classname: ClassName, quantity: Amount, ground_quantity: Amount })),
    };
    assert.equal(settleConstructionStep(pending, { ...command, materials_used: command.materials_used.slice(1) }, 1)
      .pendingPlacement.verification, 'required');
    assert.equal(settleConstructionStep(pending, { ...command, build_pose: { ...command.build_pose, host_y: 5 } }, 1)
      .pendingPlacement.verification, 'required');
    if (work.roofSupport) {
      assert.equal(reserveConstructionStep(project, { ...request, step: { ...request.step, bs_roof_other_x: -1 } }), project);
      for (const wrong of [{ roof_support: null }, { y: 2 }, { roof_support: { ...command.build_pose.roof_support, male: 'Center' } }]) {
        assert.equal(settleConstructionStep(pending, { ...command, build_pose: { ...command.build_pose, ...wrong } }, 1)
          .pendingPlacement.verification, 'required');
      }
    }
    project = settleConstructionStep(pending, command, 2);
    assert.equal(project.pendingPlacement, null);
    assert.equal(project.completed.at(-1).kind, work.kind);
    assert.equal(project.completed.at(-1).edgeId, work.edge.id);
    assert.equal(settleConstructionStep(project, command, 3), project);
  }
  for (const stage of Object.keys(bills)) {
    const work = settlementAdditionalTarget(layout, progress(), stage);
    assert.equal(work.edge.id, 'tile-1:North');
    assert.equal(work.host.z, stage === 'doors' ? 198 : 200);
    assert.equal(work.receiver, stage === 'doors' ? 'Door' : 'North');
    build(stage, work, bills[stage]);
  }
  const remaining = ['tile-1:East', 'tile-2:West', 'tile-3:South', 'tile-3:East', 'tile-4:South', 'tile-4:West'];
  for (const edgeId of remaining) {
    assert.equal(settlementAdditionalTarget(layout, progress(), 'roofFrames'), null);
    const frame = settlementWallTarget(layout, progress(), 'wallFrames');
    assert.equal(frame.edge.id, edgeId);
    build('wallFrames', frame, bills.doorwayFrames);
    const wall = settlementWallTarget(layout, progress(), 'walls');
    assert.equal(wall.edge.id, edgeId);
    build('walls', wall, bills.doorways);
  }
  assert.deepEqual(progress().walls.filter(piece => piece.edgeId).map(piece => piece.edgeId), remaining);
  assert.equal(progress().doors.length, 1);
  assert.equal(settlementAdditionalTarget(layout, progress(), 'doors'), null);
  const roofBill = [{ ClassName: 'WoodenPlank', Amount: 11 }, { ClassName: 'Nail', Amount: 26 }, { ClassName: 'BurlapSack', Amount: 2 }];
  for (const [index, panel] of layout.enclosure.roof.entries()) {
    const frame = settlementAdditionalTarget(layout, progress(), 'roofFrames');
    assert.equal(frame.edge.id, panel.id);
    assert.equal(frame.roofHeight, 5);
    assert.equal(frame.roofSupport.nativePose.classname, index ? 'BSBB_WALL4_PLK' : 'BSBB_WALLDOOR_PLK');
    build('roofFrames', frame, bills.doorwayFrames);
    build('roofs', settlementAdditionalTarget(layout, progress(), 'roofs'), roofBill);
  }
  assert.equal(currentStage(), null);
  assert.deepEqual(progress().roofs.map(piece => piece.edgeId), layout.enclosure.roof.map(panel => panel.id));
  const saved = JSON.parse(JSON.stringify(project));
  assert.equal(settlementStage({ frames: 4, floors: 4 }, true, true, saved.layout, constructionProgress(saved)), null);
  const damagedEvidence = constructionProgress(saved);
  damagedEvidence.floors = damagedEvidence.floors.slice(1);
  assert.equal(settlementStage({ frames: 4, floors: 4 }, true, true, saved.layout, damagedEvidence), 'enclosure');
});

test('wall and window frame-to-PLK receipts require the native floor socket, pose and exact bills', () => {
  const completed = [];
  for (let index = 0; index < 4; index++) {
    const site = { x: 100 + (index % 2) * 4, z: 200 + Math.floor(index / 2) * 4 };
    completed.push({ kind: 'frame', ...site, id: 'frame-' + index });
    completed.push({ kind: 'floor', ...site, id: 'floor-' + index });
  }
  const project = { members: ['builder'], freeBuild: true, completed };
  const wallFrameCost = [{ ClassName: 'WoodenPlank', Amount: 4 }, { ClassName: 'Nail', Amount: 6 }];
  const wallCost = [{ ClassName: 'WoodenPlank', Amount: 13 }, { ClassName: 'Nail', Amount: 36 },
    { ClassName: 'MetalWire', Amount: 1 }];
  const windowFrameCost = [{ ClassName: 'WoodenPlank', Amount: 3 }, { ClassName: 'Nail', Amount: 6 }];
  const windowCost = [{ ClassName: 'WoodenPlank', Amount: 13 }, { ClassName: 'Nail', Amount: 36 },
    { ClassName: 'MetalWire', Amount: 1 }];
  const socket = { receiver: 'North', male: 'Bottom' };
  const blueprintInventory = [{ classname: 'BSBB_Blueprint', quantity: 0, health: 100 }];
  assert.equal(nextSettlementMaterials(project, [{ slot: 'builder', live: true, inventory: blueprintInventory }],
    { wallFrames: wallFrameCost }).requiredTool, 'BSBB_Blueprint');
  const wallFrameRequest = { id: 'wall-frame', slot: 'builder', expectedMaterials: wallFrameCost,
    step: { x: 100, z: 200, kind: 'wallFrame', ...socket } };
  assert.equal(settlementStage({ headquarters: null, frames: 4, floors: 4 }, true, true), 'wallFrames');
  const wallFramePending = reserveConstructionStep(project, wallFrameRequest);
  assert.notEqual(wallFramePending, project);
  const wallFramePose = { classname: 'BSBB_WALL4_FR', x: 100, y: 1, z: 198,
    terrain_min_y: 0.8, terrain_max_y: 1.2, host_classname: 'BSBB_FOUND4_T1',
    host_x: 100, host_y: 1, host_z: 200, host_receiver: socket.receiver, host_male: socket.male };
  const wallFrameCommand = { id: 'wall-frame', status: 'done', action: 'sgc_place_bs_wall',
    detail: 'Placed native BSBB_WALL4_FR at <100, 1, 198>', build_pose: wallFramePose,
    materials_used: [{ classname: 'WoodenPlank', quantity: 4, ground_quantity: 4 },
      { classname: 'Nail', quantity: 6, ground_quantity: 6 }] };
  const wrongSocket = settleConstructionStep(wallFramePending, { ...wallFrameCommand,
    build_pose: { ...wallFramePose, host_receiver: 'South' } }, 40);
  assert.equal(wrongSocket.completed.length, completed.length);
  assert.equal(wrongSocket.pendingPlacement.verification, 'required');
  const framedWall = settleConstructionStep(wallFramePending, wallFrameCommand, 50);
  assert.equal(constructionProgress(framedWall).wallFrames.length, 1);
  assert.equal(settlementStage({ headquarters: null, frames: 4, floors: 4, wallFrames: 1 }, true, true), 'walls');
  assert.equal(nextSettlementMaterials(framedWall, [{ slot: 'builder', live: true,
    inventory: [{ classname: 'Hammer', quantity: 1, health: 100 }] }], { walls: wallCost }).requiredTool, 'Hammer');

  const wallRequest = { id: 'wall-finish', slot: 'builder', expectedMaterials: wallCost,
    step: { x: 100, z: 200, kind: 'wall', ...socket } };
  const wallPending = reserveConstructionStep(framedWall, wallRequest);
  const wallPose = { ...wallFramePose, classname: 'BSBB_WALL4_PLK' };
  const wallCommand = { id: 'wall-finish', status: 'done', action: 'sgc_finish_bs_wall',
    detail: 'Native BS wall upgrade completed', build_pose: wallPose,
    materials_used: [{ classname: 'WoodenPlank', quantity: 13, ground_quantity: 13 },
      { classname: 'Nail', quantity: 36, ground_quantity: 36 },
      { classname: 'MetalWire', quantity: 1, ground_quantity: 1 }] };
  const walled = settleConstructionStep(wallPending, wallCommand, 60);
  assert.equal(constructionProgress(walled).walls.length, 1);
  assert.equal(settlementStage({ headquarters: null, frames: 4, floors: 4, wallFrames: 1, walls: 1 }, true, true), 'windowFrames');
  assert.equal(reserveConstructionStep(walled, wallFrameRequest), walled);

  const windowFrameRequest = { id: 'window-frame', slot: 'builder', expectedMaterials: windowFrameCost,
    step: { x: 104, z: 200, kind: 'windowFrame', ...socket } };
  const windowFramePending = reserveConstructionStep(walled, windowFrameRequest);
  assert.notEqual(windowFramePending, walled);
  const windowFramePose = { ...wallFramePose, classname: 'BSBB_WALLWIN_FR', x: 104, z: 198,
    host_x: 104, host_z: 200 };
  const windowFrameCommand = { id: 'window-frame', status: 'done', action: 'sgc_place_bs_window',
    detail: 'Placed native BSBB_WALLWIN_FR at <104, 1, 198>', build_pose: windowFramePose,
    materials_used: [{ classname: 'WoodenPlank', quantity: 3, ground_quantity: 3 },
      { classname: 'Nail', quantity: 6, ground_quantity: 6 }] };
  const framedWindow = settleConstructionStep(windowFramePending, windowFrameCommand, 70);
  assert.equal(constructionProgress(framedWindow).windowFrames.length, 1);
  assert.equal(settlementStage({ headquarters: null, frames: 4, floors: 4, wallFrames: 1, walls: 1,
    windowFrames: 1 }, true, true), 'windows');

  const windowRequest = { id: 'window-finish', slot: 'builder', expectedMaterials: windowCost,
    step: { x: 104, z: 200, kind: 'window', ...socket } };
  const windowPending = reserveConstructionStep(framedWindow, windowRequest);
  const windowPose = { ...windowFramePose, classname: 'BSBB_WALLWIN_PLK' };
  const windowCommand = { id: 'window-finish', status: 'done', action: 'sgc_finish_bs_window',
    detail: 'Native BS window upgrade completed', build_pose: windowPose,
    materials_used: [{ classname: 'WoodenPlank', quantity: 13, ground_quantity: 13 },
      { classname: 'Nail', quantity: 36, ground_quantity: 36 },
      { classname: 'MetalWire', quantity: 1, ground_quantity: 1 }] };
  const finished = settleConstructionStep(windowPending, windowCommand, 80);
  assert.equal(constructionProgress(finished).windows.length, 1);
  assert.equal(settlementStage({ headquarters: null, frames: 4, floors: 4, wallFrames: 1,
    walls: 1, windowFrames: 1, windows: 1 }, true, true), null);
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

test('carried burlap sacks count as discrete construction units', () => {
  const requirements = [{ ClassName: 'BurlapSack', Amount: 2 }];
  const inventory = [
    { classname: 'BurlapSack', health: 100 },
    { classname: 'BurlapSack', quantity: 0, health: 100 },
  ];
  assert.deepEqual(materialDeficits(requirements, inventory), { BurlapSack: 0 });
  assert.deepEqual(materialDeficits(requirements, inventory.slice(0, 1)), { BurlapSack: 1 });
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
  const start = (slot, inventory) => ({ slot, live: true, inventory, seq: 10, uptime: 20 });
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
  const denied = { ...before, sender: { ...before.sender, seq: 11, uptime: 21,
    command: { id: request.id, action: 'sgc_transfer_clan_material', status: 'failed', detail: 'No cargo space' },
  } };
  const refused = reconcileMaterialHandoff(saved, denied, 300);
  assert.equal(refused.pendingHandoff, null);
  assert.deepEqual(JSON.parse(JSON.stringify(refused)).handoffFailures, [
    { from: 'one', to: 'two', resource: 'Paper',
      id: 'transfer', at: 300, retryAt: 120300, detail: 'No cargo space' },
  ]);
  const earlierEngineState = { ...denied, sender: { ...denied.sender, uptime: 2 } };
  assert.equal(reconcileMaterialHandoff(saved, earlierEngineState, 300), saved);
  const resetRecipient = { ...after, recipient: { ...after.recipient, uptime: 3 } };
  assert.equal(reconcileMaterialHandoff(saved, resetRecipient, 300).handoffs, undefined);
  const unverifiable = [
    { ...denied.sender, command: { ...denied.sender.command, detail: '' } },
    { ...denied.sender, inventory: [] },
  ];
  for (const sender of unverifiable) {
    const savedHold = JSON.parse(JSON.stringify(reconcileMaterialHandoff(saved, { sender }, 300)));
    assert.equal(savedHold.pendingHandoff.verification, 'required');
    assert.equal(reconcileMaterialHandoff(savedHold, denied, 400), savedHold);
  }
  assert.equal(reconcileMaterialHandoff(expired, denied, 25001), expired);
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
    before: { sender: { ...donor, seq: 1, uptime: 39 }, recipient: { ...recipient, seq: 1, uptime: 39 } },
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
  const noDetail = settleConstructionStep(restored, { id: 'first', status: 'failed', detail: ' ' }, 1);
  assert.equal(noDetail.pendingPlacement.verification, 'required');
  const permissionFailure = settleConstructionStep(restored, { id: 'first', status: 'failed',
    detail: 'Native BS placement outcome unconfirmed: current clan permission could not be verified' }, 1);
  const reloaded = JSON.parse(JSON.stringify(permissionFailure));
  assert.equal(settleConstructionStep(reloaded, { id: 'first', status: 'failed', detail: 'Site is occupied' }, 2), reloaded);
  assert.equal(reserveConstructionStep(reloaded, other), reloaded);
  const denied = settleConstructionStep(restored, { id: 'first', status: 'failed', detail: 'Clan headquarters site is obstructed' }, 1);
  assert.equal(reserveConstructionStep(denied, other).pendingPlacement.slot, 'two');
  const confirmed = settleConstructionStep(restored, { id: 'first', status: 'done', action: 'sgc_place_bs_hq',
    detail: 'Placed native BSBB_HQ_T1 at <100, 10, 200>' }, 1);
  assert.equal(confirmed.pendingPlacement, null);
  assert.equal(confirmed.completed[0].slot, 'one');
  assert.equal(reserveConstructionStep(confirmed, other), confirmed);
  const resolved = settleConstructionStep(reloaded, { id: 'first', status: 'done', action: 'sgc_place_bs_hq',
    detail: 'Placed native BSBB_HQ_T1 at <100, 10, 200>' }, 3);
  assert.equal(resolved.pendingPlacement, null);
  assert.equal(resolved.completed.length, 1);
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
