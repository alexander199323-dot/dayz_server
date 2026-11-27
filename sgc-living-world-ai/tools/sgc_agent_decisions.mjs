export function terminalReceipt(pending, command) {
  if (!pending?.id || pending.id !== command?.id || !['done', 'failed'].includes(command.status)) return null;
  return { id: pending.id, goal: pending.goal, status: command.status, detail: command.detail ?? '' };
}

export function provisionNeed(npc) {
  if (npc.water < 1800) return 'thirst';
  if (npc.energy < 1800) return 'hunger';
  return null;
}

const dressingTypes = new Set(['BandageDressing', 'Rag']);

export function hasUsableDressing(inventory) {
  return inventory.some(item => dressingTypes.has(item.classname) && item.health > 0 && item.quantity > 0);
}

export function survivalResponse({ npc, inventory, nearby, food, drink, retryAfter, lootRetryAfter, now }) {
  const canTry = key => now >= (retryAfter?.get(key) ?? 0);
  if (npc.bleeding) {
    const need = 'bleeding';
    if (hasUsableDressing(inventory)) return { need, nativeBandaging: true };
    const dressing = nearby.filter(item => item.kind === 'item' && dressingTypes.has(item.classname)
      && Number.isFinite(item.distance) && item.distance >= 0 && item.distance <= 25
      && Math.abs(item.y - npc.pos_y) <= 1.2 && canTry('pickup:' + item.classname)
      && now >= (lootRetryAfter?.get(item.classname) ?? 0)).sort((a, b) => a.distance - b.distance)[0];
    if (dressing) return { need, goal: 'find_dressing', action: { action: 'pickup', text: dressing.classname },
      key: 'pickup:' + dressing.classname };
    return { need };
  }

  const need = provisionNeed(npc);
  if (!need) return null;
  if (npc.stomach_volume > 1150) return { need, digesting: true };

  const hasReady = field => inventory.some(item => item[field] && item.quantity > 0 && item.health > 0);
  const thirst = npc.water < 1800;
  const hunger = npc.energy < 1800;
  if (thirst && canTry('drink') && hasReady('liquid_safe')) {
    return { need, goal: 'drink', action: { action: 'drink' }, key: 'drink' };
  }
  if (hunger && canTry('eat') && hasReady('food_safe')) {
    return { need, goal: 'eat', action: { action: 'eat' }, key: 'eat' };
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

export function rankGoals(goals, profile) {
  const { ratings, traits } = profile;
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
  return [...goals].sort((first, second) => (scores[second] ?? 20) - (scores[first] ?? 20));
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
