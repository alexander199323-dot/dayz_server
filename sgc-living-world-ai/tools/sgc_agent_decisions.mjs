import { corroboratedGoalUtility, developedProfile, learnedGoalUtility } from './sgc_experiential_memory.mjs';

export function receiptActionMismatch(pending, command) {
  return Boolean(pending?.id && pending.id === command?.id && pending.site?.action
    && pending.site.action !== command.action);
}

export function terminalReceipt(pending, command) {
  if (!pending?.id || pending.id !== command?.id || !['done', 'failed'].includes(command.status)) return null;
  if (receiptActionMismatch(pending, command)) return null;
  return { id: pending.id, goal: pending.goal, status: command.status, detail: command.detail ?? '' };
}

export function weaponReloadInventoryKey(inventory) {
  const items = (Array.isArray(inventory) ? inventory : [])
    .filter(item => item && (['firearm', 'ammo', 'magazine'].includes(item.kind)
      || /^(ammo_|mag_)|_ammo_/i.test(item.classname ?? '')))
    .map(item => [item.kind ?? '', item.classname ?? '',
      Number.isFinite(item.quantity) ? item.quantity : null, Number.isFinite(item.health) ? item.health : null,
      item.parent ?? '']);
  return JSON.stringify(items.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))));
}

export function hasReloadableAmmunition(inventory) {
  return (Array.isArray(inventory) ? inventory : []).some(item => item && item.quantity > 0
    && item.parent === ''
    && (['ammo', 'magazine'].includes(item.kind) || /^(ammo_|mag_)|_ammo_/i.test(item.classname ?? '')));
}

export function findLooseMagazineForUnload(inventory, failedLoot, now) {
  if (!Array.isArray(inventory) || !Number.isFinite(now)) return null;
  return inventory.find(item => item && /^mag_/i.test(item.classname ?? '')
    && item.parent === '' && item.quantity > 0 && item.health > 0
    && now >= (failedLoot?.get(item.classname) ?? 0)) ?? null;
}

export function canRetryWeaponReload(inventory, failure, now) {
  if (!Number.isFinite(now)) return false;
  const inventoryKey = weaponReloadInventoryKey(inventory);
  return failure?.inventoryKey !== inventoryKey || !Number.isFinite(failure.retryAt) || now >= failure.retryAt;
}

export function provisionNeed(npc) {
  if (npc.water < 1800) return 'thirst';
  if (npc.energy < 1800) return 'hunger';
  return null;
}

const dressingTypes = new Set(['BandageDressing', 'Rag']);
// These vanilla classes have sealed and _Opened variants in the installed game.
const sealedFood = new Set(['TacticalBaconCan', 'PeachesCan', 'BakedBeansCan', 'SpaghettiCan', 'SardinesCan',
  'TunaCan', 'Pajka', 'Pate', 'BrisketSpread']);
const readyPackagedFood = new Set(['Crackers', 'Zagorky']);
const fruit = new Set(['Apple', 'Pear', 'Plum']);
const portableDrink = new Set(['SodaCan_Cola', 'SodaCan_Pipsi', 'SodaCan_Spite', 'SodaCan_Kvass']);
const openerClass = /^CanOpener$|Knife|Machete|Cleaver|Screwdriver|Hacksaw/;

export function hasUsableDressing(inventory) {
  return inventory.some(item => dressingTypes.has(item.classname) && item.health > 0 && item.quantity > 0);
}

export function dressingPickup(npc, inventory, nearby, now, retryAfter, lootRetryAfter) {
  if (hasUsableDressing(inventory)) return undefined;
  let nearest;
  for (const item of nearby) {
    if (item.kind !== 'item' || !dressingTypes.has(item.classname)
      || !Number.isFinite(item.distance) || item.distance < 0 || item.distance > 25
      || !Number.isFinite(item.y) || !Number.isFinite(npc.pos_y) || Math.abs(item.y - npc.pos_y) > 1.2
      || now < (retryAfter?.get('pickup:' + item.classname) ?? 0)
      || now < (lootRetryAfter?.get(item.classname) ?? 0)) continue;
    if (!nearest || item.distance < nearest.distance) nearest = item;
  }
  return nearest;
}

export function spareRagRecipe(npc, inventory, now, retryAfter) {
  if (npc.fighting || npc.in_vehicle || npc.unconscious || hasUsableDressing(inventory)) return undefined;
  const tool = inventory.find(item => item.classname === 'KitchenKnife' && item.health > 0);
  if (!tool || (npc.in_hands && npc.in_hands !== tool.classname)) return undefined;
  const garment = inventory.find(item => [true, 1].includes(item.rag_source) && item.health > 0
    && !item.worn && !item.in_hands && now >= (retryAfter?.get('cut_rags:' + item.classname) ?? 0));
  if (!garment) return undefined;
  return {
    action: { action: 'sgc_cut_spare_rags', text: garment.classname, target: tool.classname },
    key: 'cut_rags:' + garment.classname,
  };
}

function isReadyFood(item) {
  return item.food_safe && item.health > 0 && item.quantity > 0 && !sealedFood.has(item.classname);
}

function isSafeSealedFood(item) {
  return item.food_safe && item.health > 0 && sealedFood.has(item.classname);
}

function isReadyDrink(item) {
  return item.liquid_safe && item.health > 0 && item.quantity > 0;
}

function hasCanOpeningTool(inventory) {
  return inventory.some(item => item.health > 0 && openerClass.test(item.classname));
}

export function provisionSupplies({ npc, inventory, reachableLoot }) {
  const canOpen = hasCanOpeningTool(inventory);
  const usefulFood = inventory.filter(item => isReadyFood(item) || (canOpen && isSafeSealedFood(item)));
  const packaged = usefulFood.length < 2 ? reachableLoot.find(item => (readyPackagedFood.has(item.classname)
    || (canOpen && sealedFood.has(item.classname))) && !usefulFood.some(held => held.classname === item.classname)) : undefined;
  const emergencyFruit = usefulFood.length === 0 && npc.energy < 2600
    ? reachableLoot.find(item => fruit.has(item.classname)) : undefined;
  const opener = npc.energy < 1800 && !canOpen && inventory.some(isSafeSealedFood)
    ? reachableLoot.find(item => openerClass.test(item.classname)) : undefined;
  const drink = npc.water < 3500 && !inventory.some(isReadyDrink)
    ? reachableLoot.find(item => portableDrink.has(item.classname)) : undefined;
  return { packaged, emergencyFruit, opener, drink };
}

export function survivalResponse({ npc, inventory, nearby, food, drink, retryAfter, lootRetryAfter, now, nativeSpareRags }) {
  const canTry = key => now >= (retryAfter?.get(key) ?? 0);
  if (npc.bleeding) {
    const need = 'bleeding';
    if (hasUsableDressing(inventory)) return { need, nativeBandaging: true };
    const dressing = dressingPickup(npc, inventory, nearby, now, retryAfter, lootRetryAfter);
    if (dressing) return { need, goal: 'find_dressing', action: { action: 'pickup', text: dressing.classname },
      key: 'pickup:' + dressing.classname };
    const recipe = nativeSpareRags && spareRagRecipe(npc, inventory, now, retryAfter);
    if (recipe) return { need, goal: 'craft_dressing', ...recipe };
    return { need };
  }

  const need = provisionNeed(npc);
  if (!need) return null;
  if (npc.stomach_volume > 1150) return { need, digesting: true };

  const thirst = npc.water < 1800;
  const hunger = npc.energy < 1800;
  if (thirst && canTry('drink') && inventory.some(isReadyDrink)) {
    return { need, goal: 'drink', action: { action: 'drink' }, key: 'drink' };
  }
  if (hunger) {
    if (canTry('eat') && inventory.some(isReadyFood)) {
      return { need, goal: 'eat', action: { action: 'eat' }, key: 'eat' };
    }
    const can = hasCanOpeningTool(inventory) && inventory.find(item => isSafeSealedFood(item)
      && canTry('eat:' + item.classname));
    if (can) {
      return { need, goal: 'eat', action: { action: 'eat', text: can.classname }, key: 'eat:' + can.classname };
    }
  }
  if (thirst) {
    const well = nearby.filter(entity => entity.kind === 'water'
      && [entity.x, entity.y, entity.z, entity.distance].every(Number.isFinite)
      && Math.abs(entity.y - npc.pos_y) <= 2 && entity.distance <= 40
      && canTry('well:' + entity.x + ':' + entity.z)).sort((a, b) => a.distance - b.distance)[0];
    if (well) {
      const key = 'well:' + well.x + ':' + well.z;
      if (well.distance <= 4) return { need, goal: 'drink_well', action: { action: 'drink_well' }, key };
      const dx = npc.pos_x - well.x;
      const dz = npc.pos_z - well.z;
      const offset = 1 / Math.max(1, Math.hypot(dx, dz));
      return { need, goal: 'approach_well', action: { action: 'move_to', x: well.x + dx * offset,
        y: 0, z: well.z + dz * offset }, key };
    }
  }
  const supply = [thirst && drink, hunger && food].find(item => item && canTry('pickup:' + item.classname));
  if (supply) {
    return { need, goal: 'gather_survival_supply', action: { action: 'pickup', text: supply.classname },
      key: 'pickup:' + supply.classname };
  }
  return { need };
}

export function survivalGoal(survival, actions) {
  const protection = ['leave_raid_site', 'find_dressing'].find(goal => actions.has(goal));
  if (protection || survival?.goal) return protection ?? survival.goal;
  if (!survival || survival.digesting || survival.nativeBandaging) return null;
  const searchGoals = survival.need === 'bleeding' ? ['search_building'] : ['search_building', 'patrol'];
  return searchGoals.find(goal => actions.has(goal)) ?? null;
}

const specializationGoalDomains = {
  construction: new Set(['place_clan_hq', 'approach_clan_site', 'place_clan_foundation', 'approach_foundation',
    'finish_clan_floor', 'approach_floor', 'place_clan_wall', 'approach_wall', 'finish_clan_wall',
    'approach_wall_finish', 'place_clan_window', 'approach_window', 'finish_clan_window', 'approach_window_finish']),
  resource: new Set(['gather_supply', 'gather_weapon', 'gather_ammo', 'loot_airdrop', 'search_building',
    'gather_clan_hq_material', 'gather_foundation_material', 'gather_floor_material', 'gather_wall_material',
    'gather_window_material', 'gather_resource_box', 'gather_recipe_input', 'produce_build_material',
    'collect_recipe_output', 'unpack_resource_box', 'gather_camp_material', 'gather_mission_supply']),
  navigation: new Set(['patrol', 'approach_raid_entry', 'raid_bs_entry', 'seek_base_material', 'approach_timber_source']),
  cooperation: new Set(['deliver_clan_material', 'approach_clan_handoff']),
  social: new Set(['greet_survivor']),
};

function specializationFor(goals, scores, experientialMemory, clanDemand, identityKey, identityScoped) {
  const opportunities = new Map();
  for (const goal of goals) {
    const domain = specializationDomainForGoal(goal);
    if (!domain) continue;
    const domainOpportunities = opportunities.get(domain) ?? [];
    domainOpportunities.push(goal);
    opportunities.set(domain, domainOpportunities);
  }

  let best;
  for (const [domain, available] of opportunities) {
    const demand = clanDemand?.[domain];
    const facts = experientialMemory?.facts?.[domain];
    if (!Number.isFinite(demand) || demand <= 0 || !Array.isArray(facts)) continue;

    let successes = 0;
    let failures = 0;
    for (const fact of facts) {
      if (identityScoped && fact.identityKey !== identityKey) continue;
      if (Number.isSafeInteger(fact?.successes) && fact.successes >= 0) successes += fact.successes;
      if (Number.isSafeInteger(fact?.failures) && fact.failures >= 0) failures += fact.failures;
    }
    const observations = successes + failures;
    if (observations < 4 || successes <= failures) continue;

    const preference = Math.min(1, Math.max(0,
      available.reduce((sum, goal) => sum + Math.max(0, scores[goal] ?? 20), 0) / available.length / 32));
    const confidence = Math.min(1, observations / 8);
    const competence = successes / observations;
    const score = competence * confidence * preference * Math.min(1, demand / 3);
    if (score < 0.2 || (best && score <= best.score)) continue;
    best = { domain, score };
  }
  return best;
}

function specializationDomainForGoal(goal) {
  for (const [domain, domainGoals] of Object.entries(specializationGoalDomains)) {
    if (domainGoals.has(goal)) return domain;
  }
  return null;
}

export function rankGoals(goals, profile, experientialMemory, clanDemand = {}, peerMemories = [], learningContext = {}) {
  const identityScoped = Boolean(learningContext.slot);
  const developed = developedProfile(profile, experientialMemory,
    identityScoped ? learningContext.identityKey ?? null : undefined);
  const { ratings, traits } = developed;
  const scores = {
    patrol: ratings.explore * 6 + traits.curiosity / 10,
    search_building: ratings.explore * 5 + ratings.iq * 2 + traits.curiosity / 10,
    greet_survivor: ratings.social * 6 + traits.sociability / 10,
    loot_airdrop: ratings.modded * 6 + traits.greed / 10,
    raid_bs_entry: ratings.pvp * 4 + ratings.modded * 2 + (traits.aggression - traits.caution) / 10,
    approach_raid_entry: ratings.pvp * 4 + ratings.strategy * 2 + (traits.courage - traits.caution) / 10,
    gather_supply: ratings.survival * 5 + traits.caution / 10,
    gather_weapon: ratings.pvp * 5 + traits.ambition / 10,
    gather_ammo: ratings.pvp * 5 + traits.discipline / 10,
  };
  const domainForGoal = goal => {
    if (['gather_supply', 'gather_weapon', 'gather_ammo', 'loot_airdrop', 'search_building'].includes(goal)) return 'resource';
    if (['patrol', 'approach_raid_entry', 'raid_bs_entry'].includes(goal)) return 'navigation';
    if (goal === 'greet_survivor') return 'social';
    return 'construction';
  };
  const candidates = [...goals];
  const specialization = specializationFor(candidates, scores, experientialMemory, clanDemand,
    learningContext.identityKey, identityScoped);
  const sharedBonuses = new Map();
  const sharedBonus = goal => {
    if (sharedBonuses.has(goal)) return sharedBonuses.get(goal);
    const domain = specializationDomainForGoal(goal);
    const bonus = !domain || !(clanDemand?.[domain] > 0)
      ? 0 : corroboratedGoalUtility(peerMemories, domain, goal) * 6;
    sharedBonuses.set(goal, bonus);
    return bonus;
  };
  return candidates.sort((first, second) => {
    const firstBonus = specialization && specializationGoalDomains[specialization.domain].has(first)
      ? Math.min(4, specialization.score * 8) : 0;
    const secondBonus = specialization && specializationGoalDomains[specialization.domain].has(second)
      ? Math.min(4, specialization.score * 8) : 0;
    const firstScore = (scores[first] ?? 20)
      + learnedGoalUtility(experientialMemory, domainForGoal(first), first, learningContext) * 6
      + firstBonus + sharedBonus(first);
    const secondScore = (scores[second] ?? 20)
      + learnedGoalUtility(experientialMemory, domainForGoal(second), second, learningContext) * 6
      + secondBonus + sharedBonus(second);
    return secondScore - firstScore;
  });
}

export function modelDecisionKey(options, lastFind, marketLead) {
  return JSON.stringify([options, lastFind || null, marketLead ?? null]);
}

export function shouldConsultModel(options, state, key, now) {
  return options.length > 1 && (state?.key !== key || state.retryAt <= now);
}

export function projectWorkInterval(profile) {
  return 150000 - profile.ratings.build * 15000 - profile.traits.loyalty * 400;
}

export function summarizePlannerWindow(events, slots, startedAt, now, router) {
  const since = Math.max(startedAt, now - 3600000);
  const windowMs = now - since;
  const requests = Object.fromEntries(slots.map(slot => [slot, 0]));
  const model = { requests: 0, repeatedInputsSkipped: 0, accepted: 0, invalid: 0, timeout: 0, error: 0, http_error: 0,
    mode: router?.mode ?? null, lastSuccessfulBackend: null, transitions: [],
    inFlightLimit: router?.inFlightLimit ?? 1, active: router?.active ?? null, queued: router?.queued ?? null,
    peakQueued: router?.peakQueued ?? null, hostFreeMiB: router?.hostFreeMiB ?? null,
    backends: router?.backends ?? [], byBackend: {},
    fallbackReasons: {}, meanLatencyMs: null, peakLatencyMs: null, meanInputTokens: null, meanOutputTokens: null };
  const actions = { issued: 0, confirmed: 0, failed: 0, failedNavigation: 0,
    arrivedExpeditions: 0, consecutiveSameGoals: 0 };
  const latency = [];
  const queueWait = [];
  const generationSpeed = [];
  const inputTokens = [];
  const outputTokens = [];
  const lastGoal = new Map();
  for (const event of events) {
    if (event.at < since || event.at > now) continue;
    if (event.event === 'model_decision') {
      model.requests++;
      model[event.outcome]++;
      if (Object.hasOwn(requests, event.slot)) requests[event.slot]++;
      if (Number.isFinite(event.latencyMs)) latency.push(event.latencyMs);
      if (Number.isFinite(event.queueMs)) queueWait.push(event.queueMs);
      if (Number.isFinite(event.tokensPerSecond)) generationSpeed.push(event.tokensPerSecond);
      if (Number.isFinite(event.promptTokens)) inputTokens.push(event.promptTokens);
      if (Number.isFinite(event.completionTokens)) outputTokens.push(event.completionTokens);
      if (event.backend) {
        const stats = model.byBackend[event.backend] ??= { requests: 0, accepted: 0, model: event.model };
        stats.requests++;
        stats.accepted += Number(event.outcome === 'accepted');
        if (event.outcome === 'accepted') model.lastSuccessfulBackend = event.backend;
      }
    } else if (event.event === 'model_fallback' && event.reason) {
      model.fallbackReasons[event.reason] = (model.fallbackReasons[event.reason] ?? 0) + 1;
    } else if (['model_health', 'model_cooldown', 'model_recovered', 'model_host_memory'].includes(event.event)) {
      model.transitions.push(event);
    } else if (event.event === 'model_repeated_input') {
      model.repeatedInputsSkipped++;
    } else if (event.event === 'action') {
      actions.issued++;
      if (lastGoal.get(event.slot) === event.goal) actions.consecutiveSameGoals++;
      lastGoal.set(event.slot, event.goal);
    } else if (event.event === 'action_receipt') {
      if (event.status === 'done') {
        actions.confirmed++;
        if (event.goal === 'seek_base_material') actions.arrivedExpeditions++;
      } else if (event.status === 'failed') {
        actions.failed++;
        if (event.action === 'move_to') actions.failedNavigation++;
      }
    }
  }
  const mean = values => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : null;
  model.meanLatencyMs = mean(latency);
  model.peakLatencyMs = latency.length ? Math.max(...latency) : null;
  latency.sort((a, b) => a - b);
  model.medianLatencyMs = latency.length ? (latency[Math.floor((latency.length - 1) / 2)]
    + latency[Math.floor(latency.length / 2)]) / 2 : null;
  model.p95LatencyMs = latency.length ? latency[Math.ceil(latency.length * 0.95) - 1] : null;
  model.meanQueueMs = mean(queueWait);
  model.peakQueueMs = queueWait.length ? Math.max(...queueWait) : null;
  model.transitions = model.transitions.slice(-12);
  model.meanTokensPerSecond = mean(generationSpeed);
  model.meanInputTokens = mean(inputTokens);
  model.meanOutputTokens = mean(outputTokens);
  model.byAgent = Object.fromEntries(Object.entries(requests).map(([slot, count]) => [slot, {
    requests: count, hourlyRate: windowMs >= 60000 ? Math.round(count * 3600000 / windowMs * 10) / 10 : null,
  }]));
  return { sampledAt: now, windowMs, model, actions };
}
