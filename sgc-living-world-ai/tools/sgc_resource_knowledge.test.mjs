import assert from 'node:assert/strict';
import test from 'node:test';
import { acquisitionChain, acquisitionOptions, chooseLocalRecipeStep, chooseResourceBox, expeditionResources,
  nearbyResourceBox, recipeOutputPickup, resourceBoxObservation, verifyResourceBoxOutcome } from './sgc_resource_knowledge.mjs';

test('resource planning works backwards from planks to an alternative saw and a real log', () => {
  const context = { slot: 'hanna', onFoot: true, capabilities: ['nativeCarriedSaw'] };
  const log = { classname: 'WoodenLog', health: 100, quantity: 1 };
  const saw = { classname: 'HandSaw', health: 100, quantity: 0 };
  const [needsSaw] = acquisitionOptions('WoodenPlank', [log], context);
  assert.deepEqual(needsSaw.missing, [{ alternatives: ['Hacksaw', 'HandSaw'], quantity: 1 }]);
  assert.equal(needsSaw.command, null);
  assert.equal(acquisitionOptions('WoodenPlank', [log, saw], context)[0].command, 'sgc_saw_planks');
  assert.equal(acquisitionOptions('WoodenPlank', [log, saw], { ...context, fighting: true })[0].command, null);
  assert.equal(acquisitionOptions('WoodenPlank', [log, saw],
    { ...context, slot: 'sgcworld01' })[0].command, 'sgc_saw_planks');
  assert.equal(acquisitionOptions('WoodenPlank', [log, saw], { ...context, capabilities: [] })[0].enabled, false);
  assert.equal(acquisitionOptions('Paper', [log, saw], context)[0].command, null);
});

test('builders look for one reachable box and skip alternate floors and cooldowns', () => {
  const box = { kind: 'item', classname: 'NailBox', y: 20, distance: 4 };
  const ammo = { ...box, classname: 'AmmoBox_308Win_20Rnd', distance: 2 };
  const upstairs = { ...box, y: 23, distance: 3 };
  assert.equal(nearbyResourceBox([upstairs, ammo, box], [], { y: 20 }, null, 100), box);
  assert.equal(nearbyResourceBox([upstairs, ammo], [], { y: 20 }, null, 100), ammo);
  assert.equal(nearbyResourceBox([box], [], { y: 20 }, new Map([['NailBox', 101]]), 100), null);
  assert.equal(nearbyResourceBox([box], [{ ...ammo, health: 100 }], { y: 20 }, null, 100), null);
});

test('unpack verification requires native receipt, one consumed box and exact output delta', () => {
  const before = { slot: 'builder', seq: 4, live: true,
    inventory: [{ classname: 'NailBox', quantity: 1 }, { classname: 'Nail', quantity: 2 }] };
  const after = { ...before, seq: 5, inventory: [{ classname: 'Nail', quantity: 22 }],
    command: { id: 'box', action: 'sgc_unpack_resource_box', status: 'done' } };
  assert.equal(verifyResourceBoxOutcome(before, after, 'box', 'NailBox', 'Nail', 20), true);
  assert.equal(verifyResourceBoxOutcome(before, after, 'old', 'NailBox', 'Nail', 20), false);
  assert.equal(verifyResourceBoxOutcome(before, after, 'box', 'NailBox', 'Nail', 22), false);
  assert.equal(verifyResourceBoxOutcome(before, { ...after, inventory: [...after.inventory, before.inventory[0]] },
    'box', 'NailBox', 'Nail', 20), false);
});

test('paper from nail boxes requires an owned intact box and validated native adapter capability', () => {
  const box = { classname: 'NailBox', health: 100, quantity: 0 };
  const context = { slot: 'sgcworld01', onFoot: true, capabilities: ['nativeResourceBox'] };
  assert.equal(acquisitionOptions('Paper', [box], { ...context, capabilities: [] })[0].command, null);
  assert.equal(acquisitionOptions('Paper', [{ ...box, health: 0 }], context)[0].command, null);
  assert.equal(acquisitionOptions('Paper', [box], context)[0].command, 'sgc_unpack_resource_box');
  assert.equal(acquisitionOptions('Nail', [box], context)[0].text, 'NailBox');
});

test('resource planning prefers observed loose paper and will not spend a box on repeat or while injured', () => {
  const box = { classname: 'NailBox', health: 80, quantity: 0 };
  const context = { slot: 'sgcworld01', onFoot: true, capabilities: ['nativeResourceBox'] };
  const choose = (missing, overrides = {}) => chooseResourceBox(missing, [], [box], { y: 20 }, null,
    { ...context, ...overrides }, 400);
  assert.deepEqual(choose(['Paper']), {
    action: 'sgc_unpack_resource_box', text: 'NailBox', resource: 'Paper', receiptOutput: { classname: 'Nail', quantity: 70 },
  });
  assert.equal(choose(['Paper'], { looseResource: 'Paper' }), null);
  assert.equal(choose(['Paper'], { retryAt: 450 }), null);
  assert.equal(choose(['Paper'], { bleeding: true }), null);
  assert.equal(choose(['Nail']).resource, 'Nail');
  assert.equal(choose(['Nail'], { looseResource: 'Nail' }), null);
  assert.equal(choose(['MetalPlate']), null);
  assert.equal(choose(['Paper'], { capabilities: [] }), null);
});

test('resource expeditions retain gatherable alternatives and avoid unsupported zero-spawn supplies', () => {
  const nominal = new Map([['Nail', 0], ['Paper', 0], ['NailBox', 360], ['WoodenPlank', 0], ['MetalPlate', 150]]);
  const missing = ['WoodenPlank', 'Nail', 'MetalPlate'];
  assert.deepEqual(expeditionResources(missing, nominal, ['nativeResourceBox']), ['Nail', 'MetalPlate']);
  assert.deepEqual(expeditionResources(missing, nominal, ['nativeResourceBox', 'nativePlankPile']), missing);
  assert.deepEqual(expeditionResources(missing, nominal, []), ['MetalPlate']);
  assert.deepEqual(expeditionResources(['Paper'], nominal, ['nativeResourceBox']), ['Paper']);
});

test('a carried log gives a plank expedition a real missing saw to search for', () => {
  const nominal = new Map([['WoodenLog', 0], ['WoodenPlank', 0], ['Hacksaw', 0], ['HandSaw', 360]]);
  const input = { classname: 'WoodenLog', quantity: 1, health: 80 };
  const saw = { classname: 'HandSaw', quantity: 0, health: 60 };
  const missing = ['WoodenPlank'];
  const capabilities = ['nativeCarriedSaw'];
  const seek = (inventory, loot = nominal) => expeditionResources(missing, loot, capabilities, inventory);
  assert.deepEqual(seek([input]), missing);
  assert.deepEqual(seek([input, { ...saw, health: 0 }]), missing);
  assert.deepEqual(seek([]), []);
  assert.deepEqual(seek([{ ...input, health: 0 }]), []);
  assert.deepEqual(seek([{ ...input, quantity: 0 }]), []);
  assert.deepEqual(seek([input], new Map([...nominal, ['HandSaw', 0]])), []);
  assert.deepEqual(seek([input, saw]), []);
  assert.deepEqual(expeditionResources(missing, nominal, [], [input]), []);
});

test('a restarted process verifies the box from journaled inventory facts without crediting paper', () => {
  const actor = {
    npc: { alive: 1 }, seq: 41, inventory: [{ classname: 'NailBox', quantity: 0 }, { classname: 'SodaCan_Cola', quantity: 4 }],
  };
  const before = resourceBoxObservation('sgcworld25', actor, 'NailBox', 'Nail');
  assert.deepEqual(before.inventory, [{ classname: 'NailBox', quantity: 0 }]);
  const after = resourceBoxObservation('sgcworld25', {
    ...actor, seq: 42, inventory: [{ classname: 'Nail', quantity: 70 }],
    command: { id: 'box', status: 'done', action: 'sgc_unpack_resource_box' },
  }, 'NailBox', 'Nail');
  assert.equal(verifyResourceBoxOutcome(JSON.parse(JSON.stringify(before)), after, 'box', 'NailBox', 'Nail', 70), true);
  assert.equal(verifyResourceBoxOutcome(before, { ...after, seq: 5 }, 'box', 'NailBox', 'Nail', 70), false);
});

test('a plank plan can obtain a missing tool and harvest a real log before sawing', () => {
  const context = { slot: 'hanna', onFoot: true, capabilities: ['nativeCarriedSaw', 'nativeTreeHarvest'],
    observed: ['reachableLogTree'] };
  const [plan] = acquisitionChain('WoodenPlank', [], context);
  assert.equal(plan.command, null);
  const [tree] = plan.acquire[0].methods;
  assert.equal(tree.id, 'harvest_logs');
  assert.deepEqual(tree.acquire[0].alternatives, ['WoodAxe', 'FirefighterAxe', 'Hatchet']);
  assert.equal(tree.command, null);
  const axe = { classname: 'Hatchet', health: 80, quantity: 0 };
  assert.equal(acquisitionChain('WoodenLog', [axe], context)[0].command, 'sgc_harvest_local_logs');
  assert.equal(acquisitionChain('WoodenLog', [axe], { ...context, observed: [] })[0].command, null);
  assert.deepEqual(acquisitionChain('WoodenLog', [axe], { ...context, capabilities: [] }), []);
});

test('observing a stocked plank pile offers the alternate verified-gated source even without a log', () => {
  const saw = { classname: 'Hacksaw', health: 45, quantity: 0 };
  const context = { slot: 'sgcworld21', onFoot: true, capabilities: ['nativePlankPile'] };
  const possible = observed => acquisitionOptions('WoodenPlank', [saw], { ...context, observed })
    .find(option => option.id === 'saw_plank_pile');
  assert.equal(possible([]).command, null);
  assert.equal(possible(['reachablePlankPile']).command, 'sgc_salvage_local_planks');
});

test('a plank shortage prefers loose stock, then a nearby missing tool and a confirmed recipe', () => {
  const log = { classname: 'WoodenLog', quantity: 1, health: 100 };
  const saw = { classname: 'HandSaw', quantity: 0, health: 100 };
  const context = { slot: 'sgcworld21', onFoot: true, capabilities: ['nativeCarriedSaw'] };
  const groundSaw = { ...saw, kind: 'item', y: 20.1, distance: 3 };
  const choose = (held, nearby, override = {}) => chooseLocalRecipeStep('WoodenPlank', nearby, held,
    { y: 20 }, new Map(), { ...context, ...override }, 100);
  assert.deepEqual(choose([log], [groundSaw]), { action: 'pickup', text: 'HandSaw' });
  assert.deepEqual(choose([log, saw], []), { action: 'sgc_saw_planks' });
  assert.equal(choose([log, saw], [], { looseResource: 'WoodenPlank' }), null);
  assert.equal(choose([log, saw], [], { capabilities: [] }), null);
  assert.equal(choose([log, saw], [], { retryAt: 101 }), null);
  assert.equal(choose([log, saw], [], { bleeding: true }), null);
  assert.equal(choose([log], [{ ...groundSaw, y: 24 }]), null);
});

test('a confirmed ground recipe offers a real pickup only while its output is reachable', () => {
  const receipt = { action: 'sgc_saw_planks', status: 'done' };
  const planks = { kind: 'item', classname: 'WoodenPlank', distance: 1, y: 20 };
  assert.deepEqual(recipeOutputPickup(receipt, [planks], { y: 20 }, null, 10),
    { action: 'pickup', text: 'WoodenPlank' });
  assert.equal(recipeOutputPickup({ ...receipt, status: 'failed' }, [planks], { y: 20 }, null, 10), null);
  assert.equal(recipeOutputPickup(receipt, [{ ...planks, y: 24 }], { y: 20 }, null, 10), null);
  assert.equal(recipeOutputPickup(receipt, [], { y: 20 }, null, 10), null);
  assert.equal(recipeOutputPickup(receipt, [planks], { y: 20 }, new Map([['WoodenPlank', 20]]), 10), null);
});

test('a builder can acquire the axe, cut the observed tree, and saw a collected log during the axe cooldown', () => {
  const axe = { classname: 'Hatchet', health: 80, quantity: 0 };
  const saw = { classname: 'HandSaw', health: 80, quantity: 0 };
  const log = { classname: 'WoodenLog', health: 100, quantity: 1 };
  const context = { onFoot: true, capabilities: ['nativeCarriedSaw', 'nativeTreeHarvest'],
    observed: ['reachableLogTree'], sources: { reachableLogTree: { x: 12, z: 14 } } };
  const choose = (held, nearby, override = {}) => chooseLocalRecipeStep('WoodenPlank', nearby, held,
    { y: 20 }, new Map(), { ...context, ...override }, 100);
  assert.deepEqual(choose([saw], [{ ...axe, kind: 'item', y: 20, distance: 2 }]), { action: 'pickup', text: 'Hatchet' });
  assert.deepEqual(choose([saw, axe], []), { action: 'sgc_harvest_local_logs', x: 12, z: 14 });
  assert.equal(choose([saw, axe], [], { observed: [] }), null);
  assert.deepEqual(recipeOutputPickup({ action: 'sgc_harvest_local_logs', status: 'done' },
    [{ ...log, kind: 'item', distance: 1, y: 20 }], { y: 20 }, null, 100), { action: 'pickup', text: 'WoodenLog' });
  assert.deepEqual(choose([saw, axe, log], [], { recipeCooldowns: new Map([['sgc_harvest_local_logs', 500]]) }),
    { action: 'sgc_saw_planks' });
});

test('a missing timber tool is useful locally only with an observed source for that recipe', () => {
  const saw = { classname: 'HandSaw', quantity: 0, health: 80 };
  const axe = { kind: 'item', classname: 'Hatchet', distance: 3, y: 20 };
  const pile = { x: 24, z: 28 };
  const tree = { x: 12, z: 18 };
  const context = { onFoot: true, capabilities: ['nativeCarriedSaw', 'nativeTreeHarvest', 'nativePlankPile'] };
  const choose = (held, items, override = {}) => chooseLocalRecipeStep('WoodenPlank', items, held, { y: 20 },
    new Map(), { ...context, ...override }, 100);
  assert.equal(choose([saw], [axe]), null);
  assert.equal(choose([saw], [axe], { sources: { reachablePlankPile: pile } }), null);
  assert.deepEqual(choose([saw], [axe], { sources: { reachableLogTree: tree } }), { action: 'pickup', text: 'Hatchet' });
  assert.equal(choose([saw, { ...axe, health: 80 }], [], { sources: { reachableLogTree: tree } }), null);
  assert.deepEqual(choose([saw, { ...axe, health: 80 }], [], {
    observed: ['reachableLogTree'], sources: { reachableLogTree: tree },
  }), { action: 'sgc_harvest_local_logs', x: 12, z: 18 });
});
