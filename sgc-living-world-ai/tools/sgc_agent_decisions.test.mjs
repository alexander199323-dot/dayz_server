import assert from 'node:assert/strict';
import test from 'node:test';
import { agentProfile } from './sgc_agent_profiles.mjs';
import { canRetryWeaponReload, dressingPickup, findLooseMagazineForUnload, hasReloadableAmmunition, modelDecisionKey,
  projectWorkInterval, provisionSupplies, rankGoals, shouldConsultModel, summarizePlannerWindow, survivalGoal, survivalResponse,
  terminalReceipt, weaponReloadInventoryKey }
  from './sgc_agent_decisions.mjs';
import { materialExpedition, nextExpeditionStep, recordExpeditionRoute, recordExpeditionStep, rememberWaypointFailure, routeLeg,
  sharedExpeditionRouteWarnings, waypointAvailable }
  from './sgc_expeditions.mjs';
import { updateGoalPlan } from './sgc_goal_plan.mjs';
import { discoverSkill, emptyExperientialMemory, recordExperience, recordSkillReuse }
  from './sgc_experiential_memory.mjs';
import { verifyRouteRecovery } from './fixtures/sgc_route_recovery_probe.mjs';

function expeditionMove(id, site, searchKey, status, detail = '') {
  const action = 'move_to';
  return {
    pending: { id, goal: 'seek_base_material', site: { ...site, action }, searchKey },
    receipt: { id, action, status, detail },
    npc: { alive: 1, spawned: 1, pos_x: site.x, pos_z: site.z },
  };
}

test('a failed reload waits for changed firearm/ammo inventory or its bounded retry deadline', () => {
  const inventory = [
    { kind: 'firearm', classname: 'Mosin9130', quantity: 0, health: 80 },
    { kind: 'magazine', classname: 'My_DF_Weapons_Ammo_556x45_FMJ', quantity: 5, health: 100, parent: '' },
    { kind: 'food', classname: 'Apple', quantity: 1, health: 100 },
  ];
  const failure = { inventoryKey: weaponReloadInventoryKey(inventory), retryAt: 5000 };

  assert.equal(weaponReloadInventoryKey([...inventory].reverse()), failure.inventoryKey);
  assert.equal(hasReloadableAmmunition(inventory), true);
  assert.equal(hasReloadableAmmunition([{ kind: 'magazine', classname: 'EmptyMag', quantity: 0, parent: '' }]), false);
  const attachedMag = { kind: 'ammo', classname: 'Mag_P1_8Rnd', quantity: 1, health: 90, parent: 'P1' };
  assert.equal(hasReloadableAmmunition([attachedMag]), false);
  assert.notEqual(weaponReloadInventoryKey([attachedMag]), weaponReloadInventoryKey([{ ...attachedMag, parent: '' }]));
  assert.equal(canRetryWeaponReload([...inventory, { kind: 'food', classname: 'Pear', quantity: 1, health: 100 }], failure, 4999), false);
  assert.equal(canRetryWeaponReload(inventory.map(item => item.classname.startsWith('My_DF_Weapons_Ammo')
    ? { ...item, quantity: item.quantity + 1 } : item), failure, 4999), true);
  assert.equal(canRetryWeaponReload(inventory, failure, 5000), true);
});

test('magazine recovery chooses only loose, healthy, nonempty magazines outside their failure cooldown', () => {
  const attached = { classname: 'Mag_P1_8Rnd', quantity: 1, health: 90, parent: 'P1' };
  const empty = { classname: 'Mag_Ruger1022_15Rnd', quantity: 0, health: 70, parent: '' };
  const ruined = { classname: 'Mag_Glock_15Rnd', quantity: 4, health: 0, parent: '' };
  const unknownParent = { classname: 'Mag_Unknown_10Rnd', quantity: 2, health: 80 };
  const loose = { classname: 'Mag_AK74_30Rnd', quantity: 2, health: 80, parent: '' };
  const next = { classname: 'Mag_M4_30Rnd', quantity: 3, health: 80, parent: '' };
  const inventory = [attached, empty, ruined, unknownParent, loose, next];
  const failedLoot = new Map([[loose.classname, 6000]]);

  assert.equal(findLooseMagazineForUnload(inventory, failedLoot, 5999), next);
  assert.equal(findLooseMagazineForUnload(inventory, failedLoot, 6000), loose);
  assert.equal(findLooseMagazineForUnload([unknownParent], new Map(), 5000), null);
  assert.equal(findLooseMagazineForUnload([attached, empty, ruined], new Map(), 5000), null);
});

test('verified expedition experience favors a nearby proven route and yields to newer evidence or avoidance', () => {
  const origin = { x: 0, z: 0 };
  const sites = [{ x: 18, z: 0, kind: 'InfectedIndustrial' }];
  const buildings = [{ x: 19, z: 0 }, { x: 22, z: 0 }];
  const step = (routes, now = 4000, avoidance) =>
    nextExpeditionStep(materialExpedition(null, ['MetalPlate']), origin, sites, buildings, now, avoidance, routes);
  const destination = { x: 16, z: 0, action: 'move_to' };
  const pending = { id: 'walk-one', goal: 'seek_base_material', routeOrigin: origin, site: destination };
  const receipt = { id: pending.id, status: 'done', action: 'move_to' };
  const npc = { alive: 1, spawned: 1, pos_x: 16, pos_z: 0 };
  assert.equal(step().searchKey, '19:0');
  assert.equal(recordExpeditionRoute(undefined, pending, receipt, { ...npc, pos_x: 20 }, 1000), undefined);
  assert.equal(recordExpeditionRoute(undefined, pending, { ...receipt, id: 'different' }, npc, 1000), undefined);
  const once = recordExpeditionRoute(undefined, pending, receipt, npc, 1000);
  const restored = JSON.parse(JSON.stringify(once));
  assert.equal(recordExpeditionRoute(restored, pending, receipt, npc, 2000), restored);
  assert.equal(step(restored).searchKey, '19:0');
  const learned = recordExpeditionRoute(restored, { ...pending, id: 'walk-two' }, { ...receipt, id: 'walk-two' }, npc, 2000);
  assert.equal(step(learned).searchKey, '22:0');
  const otherBuilding = { x: 35, z: 0 };
  const failure = '45s ohne Fortschritt, dist=14';
  const avoid = rememberWaypointFailure([], origin, destination, failure, agentProfile('viktor'), 2500);
  assert.equal(nextExpeditionStep(materialExpedition(null, ['MetalPlate']), origin, sites,
    [...buildings, otherBuilding], 4000, avoid, learned).searchKey, '35:0');
  const revised = recordExpeditionRoute(learned, { ...pending, id: 'walk-three' },
    { ...receipt, id: 'walk-three', status: 'failed', detail: failure }, npc, 3000);
  assert.equal(step(revised).searchKey, '19:0');
  assert.equal(step(learned, 86403000).searchKey, '19:0');
  let retained = [];
  for (let index = 0; index < 30; index++) {
    const id = 'receipt-' + index;
    const x = index * 8;
    retained = recordExpeditionRoute(retained, { ...pending, id, site: { ...destination, x } },
      { ...receipt, id }, { ...npc, pos_x: x }, 4000 + index);
  }
  assert.equal(retained.length, 24);
  assert.equal(retained[0].lastReceipt, 'receipt-6');
});

test('shared expedition warnings require two fresh same-clan witnesses and yield to personal experience', () => {
  const team = 'sgc-squad-1';
  const origin = { x: 0, z: 0 };
  const sites = [{ x: 18, z: 0, kind: 'InfectedIndustrial' }];
  const buildings = [{ x: 19, z: 0 }, { x: 21.5, z: 0 }];
  const step = (shared, personal, avoidance) =>
    nextExpeditionStep(materialExpedition(null, ['MetalPlate']), origin, sites, buildings, 2000, avoidance, personal, shared);
  const witness = (slot, id, actualTeam = team) => {
    const move = expeditionMove(id, { x: 13, z: 0 }, '19:0', 'failed', '45s ohne Fortschritt, dist=14');
    const expeditionRoutes = recordExpeditionRoute([], { ...move.pending, routeOrigin: origin }, move.receipt,
      { ...move.npc, sgc_team: actualTeam }, 1000);
    return { slot, team, expeditionRoutes };
  };
  const first = witness('sgcworld01', 'first');
  const second = witness('sgcworld02', 'second');
  assert.equal(step().searchKey, '19:0');
  assert.equal(step(sharedExpeditionRouteWarnings([first], team, 2000)).searchKey, '19:0');
  assert.equal(sharedExpeditionRouteWarnings([first, witness('sgcworld02', 'first')], team, 2000).size, 0);
  assert.equal(sharedExpeditionRouteWarnings([first, { ...second, slot: first.slot }], team, 2000).size, 0);
  assert.equal(sharedExpeditionRouteWarnings([first, witness('sgcworld02', 'other-team', 'sgc-squad-2')], team, 2000).size, 0);
  assert.equal(sharedExpeditionRouteWarnings([first, second], 'sgc-squad-2', 2000).size, 0);
  assert.equal(sharedExpeditionRouteWarnings([first, second], team, 1801000).size, 0);
  const restored = JSON.parse(JSON.stringify([first, second]));
  const warning = sharedExpeditionRouteWarnings(restored, team, 2000);
  assert.equal(step(warning).searchKey, '21.5:0');
  const personal = first.expeditionRoutes.map(record => ({ ...record, wins: 3, losses: 0 }));
  assert.equal(step(warning, personal).searchKey, '19:0');
  const blocked = rememberWaypointFailure([], origin, { x: 13, z: 0 }, 'No dry, clear ground near the planned waypoint', undefined, 1500);
  assert.equal(step(warning, personal, blocked), null);
});

test('patrol avoids failed ground approaches after reload, then permits them after a personality-dependent cooldown', () => {
  const origin = { x: 0, z: 0 };
  const target = routeLeg(origin, { x: 160, z: 0 }, 80);
  const alternative = routeLeg(origin, { x: 0, z: 160 }, 80);
  const cautious = { riskTolerance: 1, traits: { caution: 85 } };
  const bold = { riskTolerance: 5, traits: { caution: 20 } };
  const failure = 'No dry, clear ground near the planned waypoint';
  const saved = rememberWaypointFailure([], origin, target, failure, cautious, 1000);
  const reloaded = JSON.parse(JSON.stringify(saved));
  const afterThreeMinutes = 181000;
  assert.equal(waypointAvailable(reloaded, origin, { x: 86, z: 2 }, afterThreeMinutes), false);
  assert.equal(waypointAvailable(reloaded, origin, alternative, afterThreeMinutes), true);
  assert.equal(waypointAvailable(rememberWaypointFailure([], origin, target, failure, bold, 1000),
    origin, target, afterThreeMinutes), true);
  assert.equal(waypointAvailable(reloaded, origin, target, 481000), true);
});

test('a stalled path rejects its approach and accepts a different route to the same waypoint', () => {
  const origin = { x: 0, z: 0 };
  const farApproach = { x: 35, z: 60 };
  const target = { x: 80, z: 0 };
  const profile = agentProfile('viktor');
  const failure = '45s ohne Fortschritt, dist=80';
  const recorded = rememberWaypointFailure([], origin, target, failure, profile, 1000);
  assert.equal(waypointAvailable(recorded, origin, target, 1100), false);
  assert.equal(waypointAvailable(recorded, farApproach, target, 1100), true);
  const both = rememberWaypointFailure(recorded, farApproach, target, failure, profile, 1100);
  assert.equal(both.length, 2);
  assert.equal(waypointAvailable(both, farApproach, target, 1200), false);
  assert.equal(rememberWaypointFailure(both, origin, target, 'A living on-foot survivor out of combat is required', profile, 1200), both);
});

test('the active roster has 30 distinct stable profiles with complete bounded ratings', () => {
  const slots = ['viktor', 'birgit', 'hanna', ...Array.from({ length: 27 }, (_, i) => 'sgcworld' + String(i + 1).padStart(2, '0'))];
  const profiles = slots.map(agentProfile);
  assert.equal(new Set(profiles.map(profile => profile.name)).size, 30);
  assert.equal(new Set(profiles.map(profile => profile.id)).size, 30);
  for (const profile of profiles) {
    assert.deepEqual(Object.keys(profile.ratings).sort(), ['build', 'crafting', 'explore', 'iq', 'medical',
      'modded', 'pvp', 'social', 'stealth', 'strategy', 'survival', 'trading']);
    assert.ok(Object.values(profile.ratings).every(value => Number.isInteger(value) && value >= 1 && value <= 5));
    assert.equal(Object.keys(profile.traits).length, 16);
    assert.ok(Object.values(profile.traits).every(value => Number.isInteger(value) && value >= 0 && value <= 100));
    assert.ok(profile.ambition && profile.archetype && profile.schedule);
  }
  assert.equal(agentProfile('constructor'), null);
  assert.equal(agentProfile('sgcworld09').name, 'Idun Berg');
});

test('profile differences change the ordering of the same eligible actions', () => {
  const profile = agentProfile('sgcworld01');
  const goals = new Set(['patrol', 'greet_survivor']);
  const explorer = { ...profile, ratings: { ...profile.ratings, explore: 5, social: 1 } };
  const diplomat = { ...profile, ratings: { ...profile.ratings, explore: 1, social: 5 } };
  assert.deepEqual(rankGoals(goals, explorer), ['patrol', 'greet_survivor']);
  assert.deepEqual(rankGoals(goals, diplomat), ['greet_survivor', 'patrol']);
});

test('a repeated receipt-backed skill improves a deterministic learning-on control experiment', () => {
  let memory = emptyExperientialMemory();
  const identityKey = 'sgcworld01|Survivor|SurvivorM_Mirek';
  const workflowKey = 'building:12:34';
  for (const [receiptId, key, action, at] of [
    ['skill-1a', 'search_building', 'move_to', 1000],
    ['skill-1b', 'gather_weapon', 'pickup', 2000],
    ['skill-2a', 'search_building', 'move_to', 3000],
    ['skill-2b', 'gather_weapon', 'pickup', 4000],
    ['reuse-context', 'search_building', 'move_to', 5000],
  ]) {
    memory = recordExperience(memory, {
      receiptId, domain: 'resource', key, action, outcome: 'done',
      context: { slot: 'sgcworld01', identityKey, workflowKey },
    }, at);
    memory = discoverSkill(memory, receiptId, at);
  }
  memory = { ...memory, facts: {} };
  const baseline = agentProfile('sgcworld01');
  const profile = {
    ...baseline,
    ratings: { ...baseline.ratings, explore: 3, pvp: 3 },
    traits: { ...baseline.traits, curiosity: 50, ambition: 50 },
  };
  const goals = ['patrol', 'gather_weapon'];
  const context = { slot: 'sgcworld01', identityKey, workflowKey, now: 5000 };
  assert.deepEqual(rankGoals(goals, profile, emptyExperientialMemory(), {}, [], context),
    ['patrol', 'gather_weapon']);
  assert.deepEqual(rankGoals(goals, profile, memory, {}, [], context),
    ['gather_weapon', 'patrol']);
  assert.deepEqual(rankGoals(goals, profile, memory, {}, [], {
    ...context, identityKey: 'sgcworld01|Replacement|SurvivorF_Rebecca',
  }), ['patrol', 'gather_weapon']);
  assert.deepEqual(rankGoals(goals, profile, memory, {}, [], {
    ...context, workflowKey: 'building:99:99',
  }), ['patrol', 'gather_weapon']);

  const oracle = (goal, trial) => goal === 'gather_weapon' ? trial < 9 : trial < 4;
  const skillKey = memory.skills.find(skill =>
    skill.goalSequence.join('>') === 'search_building>gather_weapon').key;
  let learningSuccesses = 0;
  let controlSuccesses = 0;
  for (let trial = 0; trial < 10; trial++) {
    const controlGoal = rankGoals(goals, profile, emptyExperientialMemory())[0];
    const decisionContext = { ...context, now: 6000 + trial * 100 };
    const learningGoal = rankGoals(goals, profile, { ...memory, facts: {} }, {}, [], decisionContext)[0];
    if (oracle(controlGoal, trial)) controlSuccesses++;
    const outcome = oracle(learningGoal, trial) ? 'done' : 'failed';
    if (outcome === 'done') learningSuccesses++;
    const receiptId = 'skill-reuse-' + trial;
    memory = recordExperience(memory, {
      receiptId, domain: 'resource', key: learningGoal,
      action: learningGoal === 'gather_weapon' ? 'pickup' : 'move_to', outcome,
      context: { slot: 'sgcworld01', identityKey, workflowKey },
    }, decisionContext.now);
    if (learningGoal === 'gather_weapon') {
      memory = recordSkillReuse(memory, skillKey, receiptId, outcome, decisionContext.now);
    }
    const nextStepId = 'skill-next-search-' + trial;
    memory = recordExperience(memory, {
      receiptId: nextStepId, domain: 'resource', key: 'search_building', action: 'move_to', outcome: 'done',
      context: { slot: 'sgcworld01', identityKey, workflowKey },
    }, decisionContext.now + 1);
    memory = discoverSkill(memory, nextStepId, decisionContext.now + 1);
  }
  assert.equal(learningSuccesses, 9);
  assert.equal(controlSuccesses, 4);
});

test('aggregated experience does not cross a survivor replacement boundary', () => {
  let memory = emptyExperientialMemory();
  const firstIdentity = 'sgcworld01|First|SurvivorM_Mirek';
  const replacementIdentity = 'sgcworld01|Replacement|SurvivorF_Rebecca';
  for (let i = 0; i < 5; i++) {
    memory = recordExperience(memory, {
      receiptId: 'scoped-' + i,
      domain: 'resource',
      key: 'gather_weapon',
      action: 'pickup',
      outcome: 'done',
      context: { slot: 'sgcworld01', identityKey: firstIdentity },
    }, 1000 + i);
  }
  const baseline = agentProfile('sgcworld01');
  const profile = {
    ...baseline,
    ratings: { ...baseline.ratings, explore: 3, pvp: 3 },
    traits: { ...baseline.traits, curiosity: 50, ambition: 50 },
  };
  const goals = ['patrol', 'gather_weapon'];
  assert.deepEqual(rankGoals(goals, profile, memory, {}, [], {
    slot: 'sgcworld01', identityKey: firstIdentity,
  }), ['gather_weapon', 'patrol']);
  assert.deepEqual(rankGoals(goals, profile, memory, {}, [], {
    slot: 'sgcworld01', identityKey: replacementIdentity,
  }), ['patrol', 'gather_weapon']);
});

test('verified competence forms a reversible specialization only when clan demand and an eligible task exist', () => {
  let memory = emptyExperientialMemory();
  for (let i = 0; i < 6; i++) {
    memory = recordExperience(memory, {
      receiptId: 'profession-' + i,
      domain: 'resource',
      key: 'gather_weapon',
      action: 'pickup',
      outcome: i < 4 ? 'done' : 'failed',
    }, 1000 + i);
  }
  const baseline = agentProfile('sgcworld01');
  const balanced = {
    ...baseline,
    ratings: { ...baseline.ratings, explore: 3, pvp: 3, survival: 3 },
    traits: { ...baseline.traits, curiosity: 50, ambition: 50 },
  };
  const goals = ['patrol', 'gather_weapon'];
  const originalMemory = JSON.stringify(memory);
  const originalGoals = [...goals];
  const noDemand = rankGoals(goals, balanced, memory, { resource: 0 });
  const specialized = rankGoals(goals, balanced, memory, { resource: 3 });
  assert.deepEqual(noDemand, ['patrol', 'gather_weapon']);
  assert.deepEqual(specialized, ['gather_weapon', 'patrol']);
  assert.deepEqual(rankGoals(['patrol', 'greet_survivor'], balanced, memory, { resource: 3 }),
    ['patrol', 'greet_survivor']);

  const explorer = {
    ...balanced,
    ratings: { ...balanced.ratings, explore: 5, pvp: 1 },
  };
  assert.deepEqual(rankGoals(goals, explorer, memory, { resource: 3 }), ['patrol', 'gather_weapon']);
  assert.deepEqual(rankGoals(goals, balanced, emptyExperientialMemory(), { resource: 3 }), ['patrol', 'gather_weapon']);
  assert.equal(JSON.stringify(memory), originalMemory);
  assert.deepEqual(goals, originalGoals);
});

test('two active peer memories change only a demanded same-clan decision', () => {
  const baseline = agentProfile('sgcworld01');
  const profile = {
    ...baseline,
    ratings: { ...baseline.ratings, explore: 3, pvp: 3, survival: 3 },
    traits: { ...baseline.traits, curiosity: 50, ambition: 50 },
  };
  const makePeer = slot => {
    let memory = emptyExperientialMemory();
    const identityKey = slot + '|Survivor|SurvivorM_Mirek';
    for (let i = 0; i < 5; i++) {
      memory = recordExperience(memory, {
        receiptId: slot + '-shared-' + i,
        domain: 'resource',
        key: 'gather_weapon',
        action: 'pickup',
        outcome: 'done',
        context: { slot, identityKey },
      }, Date.now() - 5000 + i);
    }
    return { slot, identityKey, memory, observedAt: Date.now() };
  };
  const goals = ['patrol', 'gather_weapon'];
  const peers = [makePeer('sgcworld02'), makePeer('sgcworld03')];
  const controlDecision = rankGoals(goals, profile, emptyExperientialMemory(), { resource: 3 })[0];
  const noDemandDecision = rankGoals(goals, profile, emptyExperientialMemory(), { resource: 0 }, peers)[0];
  const groupDecision = rankGoals(goals, profile, emptyExperientialMemory(), { resource: 3 }, peers)[0];
  assert.equal(controlDecision, 'patrol');
  assert.equal(noDemandDecision, 'patrol');
  assert.equal(groupDecision, 'gather_weapon');

  const oracle = (goal, trial) => goal === 'gather_weapon' ? trial < 9 : trial < 4;
  const groupSuccesses = Array.from({ length: 10 }, (_, trial) => oracle(groupDecision, trial)).filter(Boolean).length;
  const controlSuccesses = Array.from({ length: 10 }, (_, trial) => oracle(controlDecision, trial)).filter(Boolean).length;
  assert.equal(groupSuccesses, 9);
  assert.equal(controlSuccesses, 4);
});

test('only a matching terminal server receipt can become a recorded outcome', () => {
  const pending = { id: 'test', goal: 'greet_survivor' };
  assert.equal(terminalReceipt(pending, { id: 'old', status: 'done' }), null);
  assert.equal(terminalReceipt(pending, { id: 'test', status: 'running' }), null);
  assert.deepEqual(terminalReceipt(pending, { id: 'test', status: 'failed', detail: 'Unavailable' }),
    { ...pending, status: 'failed', detail: 'Unavailable' });
  assert.equal(terminalReceipt(pending, { id: 'test', status: 'done' }).status, 'done');
});

test('a terminal receipt must match the dispatched action when it is known', () => {
  const pending = { id: 'test', goal: 'seek_base_material', site: { action: 'move_to' } };
  assert.equal(terminalReceipt(pending, { id: 'test', action: 'pickup', status: 'done' }), null);
  assert.equal(terminalReceipt(pending, { id: 'test', status: 'done' }), null);
  assert.equal(terminalReceipt(pending, { id: 'test', action: 'move_to', status: 'done' }).status, 'done');
});

test('an expedition survives an unrelated interruption and skips an unreachable destination after reload', () => {
  const origin = { x: 0, z: 0 };
  const first = { x: 200, z: 0, kind: 'InfectedIndustrial' };
  const second = { x: 0, z: 300, kind: 'InfectedIndustrial' };
  const sites = [first, second];
  const expedition = materialExpedition(null, ['Nail', 'WoodenPlank']);
  assert.deepEqual(nextExpeditionStep(expedition, origin, sites, [], 1000), { x: 80, y: 0, z: 0 });
  const restored = JSON.parse(JSON.stringify(expedition));
  assert.equal(materialExpedition(restored, ['WoodenPlank', 'Nail']), restored);
  assert.deepEqual(restored.site, first);
  const interrupted = expeditionMove('one', { x: 80, z: 0 }, null, 'failed', 'A living on-foot survivor out of combat is required');
  assert.equal(recordExpeditionStep(restored, interrupted.pending, interrupted.receipt, interrupted.npc, 1800), null);
  assert.deepEqual(restored.checked, []);
  assert.deepEqual(restored.failures, {});
  assert.deepEqual(restored.site, first);
  const blocked = { ...interrupted.receipt, detail: '45s ohne Fortschritt, dist=14' };
  assert.equal(recordExpeditionStep(restored, interrupted.pending, blocked, { ...interrupted.npc, fighting: 1 }, 1900), null);
  assert.equal(recordExpeditionStep(restored, interrupted.pending, blocked, interrupted.npc, 2000), 'stalled');
  assert.equal(restored.checked[0].outcome, 'blocked');
  assert.deepEqual(nextExpeditionStep(restored, origin, sites, [], 3000), { x: 0, y: 0, z: 80 });
  assert.deepEqual(restored.site, second);
});

test('a surveyed building is distinguished from blocked access and blocked entries expire', () => {
  const site = { x: 20, z: 0, kind: 'InfectedVillage' };
  const expedition = materialExpedition(null, ['Paper']);
  const approach = nextExpeditionStep(expedition, { x: 0, z: 0 }, [site], [site], 0);
  assert.equal(approach.searchKey, '20:0');
  const move = expeditionMove('two', approach, approach.searchKey, 'done');
  assert.equal(recordExpeditionStep(expedition, move.pending, move.receipt, { ...move.npc, pos_x: 0 }, 9), null);
  assert.deepEqual(expedition.checked, []);
  assert.equal(recordExpeditionStep(expedition, move.pending, move.receipt, move.npc, 10), 'arrived');
  assert.equal(expedition.checked[0].outcome, 'approached');
  assert.equal(nextExpeditionStep(expedition, { x: 0, z: 0 }, [site], [site], 20), null);
  assert.equal(nextExpeditionStep(expedition, { x: 0, z: 0 }, [site], [site], 1800021).searchKey, '20:0');
});

test('a supply expedition avoids a known blocked leg and chooses a different site', () => {
  const origin = { x: 0, z: 0 };
  const original = { x: 200, z: 0, kind: 'InfectedIndustrial' };
  const sameApproach = { x: 300, z: 0, kind: 'InfectedIndustrial' };
  const alternative = { x: 0, z: 310, kind: 'InfectedIndustrial' };
  const expedition = { ...materialExpedition(null, ['Hacksaw']), site: original };
  const failure = 'No dry, clear ground near the planned waypoint';
  const avoidance = rememberWaypointFailure([], origin, { x: 80, z: 0 }, failure, agentProfile('viktor'), 1000);

  assert.deepEqual(nextExpeditionStep(expedition, origin, [original, sameApproach, alternative], [], 2000, avoidance),
    { x: 0, y: 0, z: 80 });
  assert.equal(expedition.site, alternative);
  assert.deepEqual(expedition.checked, []);
});

test('a temporarily blocked building approach does not count as surveyed', () => {
  const origin = { x: 0, z: 0 };
  const building = { x: 20, z: 0, kind: 'InfectedVillage' };
  const expedition = materialExpedition(null, ['Paper']);
  const failure = 'No dry, clear ground near the planned waypoint';
  const avoidance = rememberWaypointFailure([], origin, { x: 14, z: 0 }, failure, agentProfile('viktor'), 1000);

  assert.equal(nextExpeditionStep(expedition, origin, [building], [building], 2000, avoidance), null);
  assert.equal(expedition.site, building);
  assert.deepEqual(expedition.checked, []);
  const step = nextExpeditionStep(expedition, origin, [building], [building], avoidance[0].until, avoidance);
  assert.equal(step.searchKey, '20:0');
});

test('the isolated route probe requires two native receipts and observed arrival on the alternate', () => {
  const npc = { alive: 1, spawned: 1, name: 'Resource fixture 0', classname: 'eAI_SurvivorM_Mirek',
    sgc_team: 'sgc-squad-1', pos_x: 0, pos_z: 0 };
  const start = { npc };
  const blockedBuilding = { x: 33, z: 0 };
  const alternateBuilding = { x: 0, z: 48 };
  const input = { start, blockedBuilding, alternateBuilding };
  const first = verifyRouteRecovery(input);
  assert.deepEqual(first, { x: 27, y: 0, z: 0, searchKey: '33:0' });
  const blocked = { id: 'sgc-world-resource-fixture-first', action: 'move_to', status: 'failed',
    detail: 'No dry, clear ground near the planned waypoint' };
  const failure = { waypoint: first, snapshot: { npc, command: blocked } };
  assert.throws(() => verifyRouteRecovery({ ...input, failure: {
    ...failure, snapshot: { npc: { ...npc, fighting: 1 }, command: blocked },
  } }), /healthy on-foot/);
  assert.throws(() => verifyRouteRecovery({ ...input, failure: {
    ...failure, snapshot: { npc, command: { ...blocked, detail: 'Move interrupted during combat' } },
  } }), /native clearance refusal/);
  const alternate = verifyRouteRecovery({ ...input, failure });
  assert.deepEqual(alternate, { x: 0, y: 0, z: 42, searchKey: '0:48' });
  const command = { id: 'sgc-world-resource-fixture-second', action: 'move_to', status: 'done' };
  const arrival = { waypoint: alternate, snapshot: { npc: { ...npc, pos_z: 40 }, command } };
  assert.throws(() => verifyRouteRecovery({ ...input, failure, arrival: {
    ...arrival, snapshot: { npc, command },
  } }), /observed arrival/);
  assert.deepEqual(verifyRouteRecovery({ ...input, failure, arrival }), {
    BlockedReceipt: blocked.id, BlockedOutcome: 'clearance', AlternateReceipt: command.id, AlternateDistanceMetres: 2,
    Buildings: [{ key: '33:0', outcome: 'blocked' }, { key: '0:48', outcome: 'approached' }],
  });
});

test('a paper expedition can choose nearby industrial loot over distant residential areas', () => {
  const industrial = { x: 140, z: 0, kind: 'InfectedIndustrial' };
  const village = { x: 300, z: 0, kind: 'InfectedVillage' };
  const expedition = materialExpedition(null, ['Paper']);
  nextExpeditionStep(expedition, { x: 0, z: 0 }, [village, industrial], [], 100);
  assert.equal(expedition.site, industrial);
});

test('a settlement plan retains its stage, missing resources and project through treatment and restart', () => {
  const profile = agentProfile('viktor');
  const observation = { projectId: 'clan:settlement', stage: 'headquarters', missing: ['Nail'], supported: true };
  let plan = updateGoalPlan(null, observation, profile, 100);
  plan = updateGoalPlan(plan, { ...observation, interruption: 'Treat bleeding' }, profile, 200);
  assert.equal(plan.status, 'suspended');
  plan = updateGoalPlan(JSON.parse(JSON.stringify(plan)), observation, profile, 300);
  assert.equal(plan.status, 'active');
  assert.equal(plan.stage, 'headquarters');
  assert.equal(plan.projectId, 'clan:settlement');
  assert.deepEqual(plan.missing, ['Nail']);
  assert.match(plan.reason, /Resuming/);
  updateGoalPlan(plan, { ...observation, stage: 'frames' }, profile, 400);
  assert.deepEqual(plan.completed, ['blueprint', 'headquarters']);
  assert.deepEqual(plan.remaining, ['frames', 'floors']);
});

test('an abandoned settlement retries route-budget exhaustion without waiting through cooldown', () => {
  const profile = agentProfile('viktor');
  const observation = { projectId: 'clan:settlement', stage: 'headquarters', missing: [], supported: true };
  const previous = { ...updateGoalPlan(null, observation, profile, 100),
    status: 'abandoned', failures: 9, reason: 'The route failure budget was exhausted.', retryAfter: 10000 };

  const resumed = updateGoalPlan(previous, observation, profile, 200);

  assert.equal(resumed.status, 'active');
  assert.equal(resumed.failures, 0);
  assert.equal(resumed.stage, 'headquarters');
  assert.deepEqual(resumed.completed, ['blueprint']);
  const timedOut = { ...previous, reason: 'The stage exceeded its time budget.' };
  assert.equal(updateGoalPlan(timedOut, observation, profile, 200).status, 'abandoned');
});

test('hunger suspends construction even when the survivor must search for food', () => {
  const planObservation = { projectId: 'clan:settlement', stage: 'headquarters', missing: ['Nail'], supported: true };
  const profile = agentProfile('viktor');
  const input = { npc: { water: 4500, energy: 1750, stomach_volume: 0 }, inventory: [], nearby: [], now: 200 };
  const response = survivalResponse(input);
  const options = new Map([['gather_clan_hq_material', {}], ['search_building', {}], ['patrol', {}]]);
  assert.equal(survivalGoal(response, options), 'search_building');
  const previous = updateGoalPlan(null, planObservation, profile, 100);
  const suspended = updateGoalPlan(previous, { ...planObservation, interruption: response.need }, profile, 200);
  assert.equal(suspended.status, 'suspended');
  const recovered = survivalResponse({ ...input, npc: { ...input.npc, energy: 1850 } });
  const resumed = updateGoalPlan(JSON.parse(JSON.stringify(suspended)), { ...planObservation, interruption: recovered?.need }, profile, 300);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.stage, 'headquarters');
  assert.deepEqual(resumed.missing, ['Nail']);
});

test('hunger selects a safe sealed can at zero reported quantity only with a usable opener', () => {
  const beans = { classname: 'BakedBeansCan', food_safe: true, quantity: 0, health: 80 };
  const opener = { classname: 'CanOpener', health: 70, quantity: 0 };
  const input = { npc: { water: 4500, energy: 1750, stomach_volume: 0 }, inventory: [beans, opener], nearby: [], now: 200 };
  assert.deepEqual(survivalResponse(input), { need: 'hunger', goal: 'eat', action: { action: 'eat', text: 'BakedBeansCan' },
    key: 'eat:BakedBeansCan' });
  assert.deepEqual(survivalResponse({ ...input, retryAfter: new Map([['eat:BakedBeansCan', 201]]) }), { need: 'hunger' });
  assert.deepEqual(survivalResponse({ ...input, inventory: [{ ...beans, food_safe: false }, opener] }), { need: 'hunger' });
  assert.deepEqual(survivalResponse({ ...input, inventory: [{ ...beans, quantity: 20 }, { ...opener, health: 0 }] }),
    { need: 'hunger' });
  const opened = { ...beans, classname: 'BakedBeansCan_Opened', quantity: 150 };
  assert.deepEqual(survivalResponse({ ...input, inventory: [beans, opener, opened] }).action, { action: 'eat' });
});

test('unusable provisions do not block safe resupply and safe sealed food can justify finding an opener', () => {
  const beans = { classname: 'BakedBeansCan', food_safe: true, quantity: 0, health: 80 };
  const apple = { classname: 'Apple', food_safe: false, quantity: 100, health: 70 };
  const soda = { classname: 'SodaCan_Cola', liquid_safe: false, quantity: 100, health: 70 };
  const opener = { classname: 'CanOpener' };
  const input = { npc: { water: 1750, energy: 1750 }, inventory: [beans, apple, soda], reachableLoot: [beans, apple, soda, opener] };
  assert.deepEqual(provisionSupplies(input), { packaged: undefined, emergencyFruit: apple, opener, drink: soda });
  const ready = { ...soda, liquid_safe: true };
  const supplied = provisionSupplies({ ...input, inventory: [beans, ready, { ...opener, health: 70 }] });
  assert.deepEqual(supplied, { packaged: undefined, emergencyFruit: undefined, opener: undefined, drink: undefined });
  assert.equal(provisionSupplies({ ...input, reachableLoot: [opener] }).opener, opener);
});

test('bleeding keeps a construction plan suspended until the observed wound clears', () => {
  const profile = agentProfile('viktor');
  const observation = { projectId: 'clan:settlement', stage: 'frames', missing: ['WoodenPlank'], supported: true };
  const input = { npc: { bleeding: true, water: 4500, energy: 4500 }, inventory: [], nearby: [], now: 200 };
  const plan = updateGoalPlan(null, observation, profile, 100);
  const wounded = survivalResponse(input);
  assert.deepEqual(wounded, { need: 'bleeding' });
  const actions = new Map([['place_clan_foundation', {}], ['patrol', {}]]);
  assert.equal(survivalGoal(wounded, actions), null);
  actions.set('search_building', { action: 'move_to' });
  assert.equal(survivalGoal(wounded, actions), 'search_building');
  const suspended = updateGoalPlan(plan, { ...observation, interruption: wounded.need }, profile, 200);
  assert.equal(suspended.status, 'suspended');
  const owned = survivalResponse({ ...input, inventory: [{ classname: 'Rag', quantity: 2, health: 80 }] });
  assert.deepEqual(owned, { need: 'bleeding', nativeBandaging: true });
  assert.equal(survivalGoal(owned, actions), null);
  const healed = survivalResponse({ ...input, npc: { ...input.npc, bleeding: false } });
  const resumed = updateGoalPlan(JSON.parse(JSON.stringify(suspended)), { ...observation, interruption: healed?.need }, profile, 400);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.stage, 'frames');
  assert.equal(resumed.pausedMs, 200);
  assert.deepEqual(resumed.missing, ['WoodenPlank']);
});

test('bleeding selects a nearby dressing over provisioning and respects failed pickup cooldowns', () => {
  const bandage = { kind: 'item', classname: 'BandageDressing', y: 14, distance: 4 };
  const rag = { kind: 'item', classname: 'Rag', y: 14, distance: 5 };
  const input = {
    npc: { bleeding: true, water: 1000, energy: 1200, pos_y: 14, stomach_volume: 1170 },
    inventory: [{ classname: 'Rag', quantity: 0, health: 80 }, { classname: 'BandageDressing', quantity: 1, health: 0 }],
    nearby: [{ ...bandage, y: 18, distance: 2 }, { ...bandage, distance: 26 }, rag, bandage],
    now: 200,
  };
  const response = survivalResponse(input);
  assert.deepEqual(response, { need: 'bleeding', goal: 'find_dressing', action: { action: 'pickup', text: 'BandageDressing' },
    key: 'pickup:BandageDressing' });
  assert.equal(survivalResponse({ ...input, lootRetryAfter: new Map([['BandageDressing', 201]]) }).action.text, 'Rag');
  assert.deepEqual(survivalResponse({ ...input, nearby: input.nearby.slice(0, 2) }), { need: 'bleeding' });
  assert.deepEqual(survivalResponse({ ...input, retryAfter: new Map([['pickup:BandageDressing', 201], ['pickup:Rag', 201]]) }),
    { need: 'bleeding' });
});

test('bleeding can use a native spare-garment recipe when dressings are unavailable', () => {
  const shirt = { classname: 'TShirt_Blue', health: 70, rag_source: true };
  const knife = { classname: 'KitchenKnife', health: 50 };
  const context = {
    npc: { bleeding: true, pos_y: 10 },
    inventory: [shirt, knife],
    nearby: [],
    now: 200,
    nativeSpareRags: true,
  };
  const treatment = survivalResponse(context);
  assert.deepEqual(treatment, {
    need: 'bleeding', goal: 'craft_dressing', key: 'cut_rags:TShirt_Blue',
    action: { action: 'sgc_cut_spare_rags', text: 'TShirt_Blue', target: 'KitchenKnife' },
  });
  assert.equal(survivalGoal(treatment, new Map([['place_clan_wall', {}]])), 'craft_dressing');
  const rag = { kind: 'item', classname: 'Rag', y: 10, distance: 1 };
  assert.equal(survivalResponse({ ...context, nearby: [rag] }).goal, 'find_dressing');
  assert.deepEqual(survivalResponse({ ...context, inventory: [shirt, knife, { ...rag, health: 50, quantity: 1 }] }),
    { need: 'bleeding', nativeBandaging: true });

  for (const change of [
    { nativeSpareRags: false },
    { inventory: [shirt] },
    { inventory: [{ ...shirt, rag_source: undefined }, knife] },
    { inventory: [{ ...shirt, worn: true }, knife] },
    { inventory: [shirt, { ...knife, health: 0 }] },
    { npc: { ...context.npc, in_hands: 'Pitchfork' } },
    { retryAfter: new Map([['cut_rags:TShirt_Blue', 201]]) },
  ]) {
    assert.deepEqual(survivalResponse({ ...context, ...change }), { need: 'bleeding' });
  }
});

test('thirst prioritizes a safe held drink and approaches an observed reachable well', () => {
  const npc = { water: 1770, energy: 4000, pos_x: 10, pos_y: 0.1, pos_z: 30 };
  const nextFloor = { kind: 'water', x: 10, y: 4, z: 30, distance: 3.9 };
  const well = { kind: 'water', x: 10, y: 0.1, z: 40, distance: 10 };
  const context = { npc, nearby: [nextFloor, well], inventory: [], now: 1000 };
  const approach = survivalResponse(context);
  assert.equal(approach.goal, 'approach_well');
  assert.deepEqual(approach.action, { action: 'move_to', x: 10, y: 0, z: 39 });
  const reachable = { ...well, z: 33, distance: 3 };
  assert.equal(survivalResponse({ ...context, nearby: [nextFloor, reachable] }).goal, 'drink_well');
  assert.equal(survivalResponse({ ...context, inventory: [{ liquid_safe: true, health: 80, quantity: 150 }] }).goal, 'drink');
  assert.equal(survivalResponse({ ...context, inventory: [{ liquid_safe: false, health: 80, quantity: 150 }] }).goal, 'approach_well');
  const cooldown = new Map([[approach.key, 2000]]);
  assert.deepEqual(survivalResponse({ ...context, retryAfter: cooldown, drink: { classname: 'SodaCan_Cola' } }).action,
    { action: 'pickup', text: 'SodaCan_Cola' });
});

test('digestion keeps a construction plan suspended without another consumption or building command', () => {
  const response = survivalResponse({ npc: { water: 1600, energy: 1700, stomach_volume: 1170 }, inventory: [
    { liquid_safe: true, health: 100, quantity: 100 },
  ], nearby: [], now: 100 });
  assert.equal(response.need, 'thirst');
  assert.equal(survivalGoal(response, new Map([['place_clan_hq', {}], ['patrol', {}]])), null);
  const bleeding = new Map([['find_dressing', {}]]);
  assert.equal(survivalGoal(response, bleeding), 'find_dressing');
});

test('time spent suspended survives reload and does not expire the construction stage', () => {
  const profile = agentProfile('viktor');
  const observation = { projectId: 'clan:settlement', stage: 'headquarters', missing: ['Nail'], supported: true };
  const lifetime = 2 * 60 * 60 * 1000;
  let plan = updateGoalPlan(null, observation, profile, 100);
  plan = updateGoalPlan(plan, { ...observation, interruption: 'Hunger' }, profile, 1100);
  const snapshot = JSON.parse(JSON.stringify(plan));
  plan = updateGoalPlan(snapshot, observation, profile, lifetime + 1100);
  assert.equal(plan.status, 'active');
  assert.equal(plan.startedAt, 100);
  assert.equal(plan.pausedMs, lifetime);
  plan = updateGoalPlan(plan, observation, profile, 2 * lifetime + 100);
  assert.equal(plan.status, 'abandoned');
  assert.match(plan.reason, /time budget/);
});

test('cautious and bold agents recover from the same navigation failures differently', () => {
  const base = agentProfile('viktor');
  const cautious = { ...base, riskTolerance: 1, traits: { ...base.traits, caution: 95 } };
  const bold = { ...base, riskTolerance: 5, traits: { ...base.traits, caution: 20 } };
  const site = { x: 60, z: 10, kind: 'InfectedIndustrial' };
  const recording = profile => {
    const expedition = materialExpedition(null, ['Nail']);
    expedition.site = site;
    for (const at of [100, 200]) {
      const move = expeditionMove('walk-' + at, site, '60:10', 'failed', 'No dry, clear ground near the planned waypoint');
      recordExpeditionStep(expedition, move.pending, move.receipt, move.npc, at, profile);
    }
    return expedition.checked[0];
  };
  assert.equal(recording(cautious).outcome, 'unreachable_for_expedition');
  assert.equal(recording(bold).outcome, 'blocked');
  assert.ok(recording(cautious).until > recording(bold).until);
  const observation = { projectId: 'clan:settlement', stage: 'frames', missing: ['Nail'], supported: true };
  const plan = { ...updateGoalPlan(null, observation, cautious, 1), failures: 6 };
  assert.equal(updateGoalPlan(structuredClone(plan), observation, cautious, 300).status, 'abandoned');
  assert.equal(updateGoalPlan(structuredClone(plan), observation, bold, 300).status, 'active');
});
test('planner measurement counts event receipts inside the window and uses observed token usage only', () => {
  const now = 3700000;
  const busy = 3650000;
  const events = [
    { event: 'model_decision', at: 50000, slot: 'one', outcome: 'accepted', latencyMs: 9999 },
    { event: 'model_decision', at: busy, slot: 'one', outcome: 'accepted', latencyMs: 300, promptTokens: 20, completionTokens: 2 },
    { event: 'model_decision', at: busy, slot: 'one', outcome: 'timeout', latencyMs: 2500 },
    { event: 'model_repeated_input', at: busy, slot: 'one' },
    { event: 'model_host_memory', at: busy, backend: 'primary', availableMiB: 3456, blocked: true },
    { event: 'action', at: busy, slot: 'one', goal: 'seek_base_material' },
    { event: 'action', at: busy + 1, slot: 'one', goal: 'seek_base_material' },
    { event: 'action_receipt', at: busy + 1, status: 'failed', action: 'move_to', goal: 'seek_base_material' },
    { event: 'action_receipt', at: now, status: 'done', action: 'move_to', goal: 'seek_base_material' },
  ];
  const stats = summarizePlannerWindow(events, ['one', 'two'], 0, now, { hostFreeMiB: 3456 });
  assert.equal(stats.windowMs, 3600000);
  assert.equal(stats.model.requests, 2);
  assert.equal(stats.model.repeatedInputsSkipped, 1);
  assert.equal(stats.model.meanLatencyMs, 1400);
  assert.equal(stats.model.peakLatencyMs, 2500);
  assert.equal(stats.model.meanInputTokens, 20);
  assert.equal(stats.model.hostFreeMiB, 3456);
  assert.equal(stats.model.transitions[0].backend, 'primary');
  assert.deepEqual(stats.model.byAgent, { one: { requests: 2, hourlyRate: 2 }, two: { requests: 0, hourlyRate: 0 } });
  assert.deepEqual(stats.actions, { issued: 2, confirmed: 1, failed: 1, failedNavigation: 1, arrivedExpeditions: 1,
    consecutiveSameGoals: 1 });
  assert.equal(summarizePlannerWindow(events, ['one', 'two'], busy, now).model.byAgent.one.hourlyRate, null);
});
test('an unchanged action shortlist skips redundant strategic inference while new evidence can replan', () => {
  const options = ['search_building', 'patrol'];
  const key = modelDecisionKey(options, 'Bandage dressing');
  const attempt = { key, retryAt: 60000 };
  assert.equal(shouldConsultModel(options, null, key, 100), true);
  assert.equal(shouldConsultModel(options, attempt, key, 150), false);
  assert.equal(shouldConsultModel(options, attempt, key, 60000), true);
  assert.equal(shouldConsultModel(options, attempt, modelDecisionKey(options, 'Fresh water'), 150), true);
  assert.equal(shouldConsultModel(['patrol'], null, key, 100), false);
});

test('a builder with more skill and loyalty returns to committed projects more frequently', () => {
  const builder = { ratings: { build: 5 }, traits: { loyalty: 90 } };
  const opportunist = { ratings: { build: 2 }, traits: { loyalty: 35 } };
  assert.equal(projectWorkInterval(builder), 39000);
  assert.equal(projectWorkInterval(opportunist), 106000);
});
test('changes to supply needs carry forward location-specific access failures', () => {
  const previous = {
    objective: 'Nail,WoodenPlank', site: null, failures: { '100:200': { count: 2, at: 9 } },
    checked: [{ key: '100:200', kind: 'area', outcome: 'blocked', until: 1000 },
      { key: '300:400', kind: 'area', outcome: 'surveyed', until: 1000 }],
  };
  const next = materialExpedition(previous, ['Nail']);
  assert.equal(next.objective, 'Nail');
  assert.deepEqual(next.checked.map(entry => entry.key), ['100:200']);
  assert.equal(next.failures['100:200'].count, 2);
});

test('dressing pickup selects reachable same-level supplies only when reserves are empty', () => {
  const npc = { pos_y: 10 };
  const observations = [
    { kind: 'item', classname: 'Rag', distance: 1, y: 12 },
    { kind: 'item', classname: 'Rag', distance: 7, y: 10 },
    { kind: 'item', classname: 'BandageDressing', distance: 4, y: 10 },
  ];
  assert.equal(dressingPickup(npc, [], observations, 100), observations[2]);
  assert.equal(dressingPickup(npc, [], observations, 100, undefined, new Map([['BandageDressing', 105]])), observations[1]);
  assert.equal(dressingPickup(npc, [{ classname: 'Rag', health: 50, quantity: 1 }], observations, 100), undefined);
  assert.equal(dressingPickup({}, [], observations, 100), undefined);
});
