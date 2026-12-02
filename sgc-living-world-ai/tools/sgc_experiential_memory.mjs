export const EXPERIENCE_SCHEMA = 1;

const domainLimit = 24;
const episodeLimit = 48;
const factLimit = 24;
const skillLimit = 16;
const receiptLimit = 24;

const allowedActions = new Set([
  'move_to', 'patrol', 'pickup', 'give_item', 'wear', 'eat', 'drink',
  'sgc_pickup_firearm', 'sgc_pickup_ammunition', 'sgc_attach_weapon_item',
  'sgc_cut_spare_rags', 'sgc_stage_bs_wall_supply', 'sgc_finish_bs_floor',
  'sgc_place_bs_foundation', 'sgc_place_bs_headquarters',
  'sgc_place_bs_planned_wall', 'sgc_finish_bs_planned_wall',
]);

export function emptyExperientialMemory() {
  return { version: EXPERIENCE_SCHEMA, episodes: [], facts: {}, skills: [], relationships: {}, transfers: [] };
}

function validMemory(memory) {
  return memory && memory.version === EXPERIENCE_SCHEMA
    && Array.isArray(memory.episodes) && memory.facts && typeof memory.facts === 'object'
    && Array.isArray(memory.skills)
    && (!memory.relationships || typeof memory.relationships === 'object')
    && (!memory.transfers || Array.isArray(memory.transfers));
}

export function normalizeExperientialMemory(memory) {
  if (!validMemory(memory)) return emptyExperientialMemory();
  const facts = {};
  for (const [domain, records] of Object.entries(memory.facts)) {
    if (!Array.isArray(records)) continue;
    facts[domain] = records.filter(record =>
      record && typeof record.key === 'string' && typeof record.action === 'string'
      && Number.isInteger(record.successes) && record.successes >= 0
      && Number.isInteger(record.failures) && record.failures >= 0
      && Number.isFinite(record.utility) && Number.isFinite(record.confidence))
      .slice(-factLimit);
  }
  return {
    version: EXPERIENCE_SCHEMA,
    episodes: memory.episodes.filter(record =>
      record && typeof record.receiptId === 'string' && typeof record.domain === 'string'
      && typeof record.action === 'string' && ['done', 'failed'].includes(record.outcome))
      .slice(-episodeLimit),
    facts,
    skills: memory.skills.filter(skill =>
      skill && typeof skill.key === 'string' && Array.isArray(skill.sequence)
      && skill.sequence.length >= 2 && skill.sequence.every(action => allowedActions.has(action)))
      .slice(-skillLimit),
    relationships: memory.relationships && typeof memory.relationships === 'object'
      ? memory.relationships : {},
    transfers: Array.isArray(memory.transfers)
      ? memory.transfers.filter(transfer => transfer && typeof transfer.receiptId === 'string'
        && typeof transfer.sourceSlot === 'string' && typeof transfer.recipientSlot === 'string'
        && typeof transfer.skillKey === 'string').slice(-16)
      : [],
  };
}

export function recordExperience(memory, episode, now = Date.now()) {
  const current = normalizeExperientialMemory(memory);
  if (!episode?.receiptId || !episode.domain || !episode.action
    || !['done', 'failed'].includes(episode.outcome)) return current;
  if (current.episodes.some(record => record.receiptId === episode.receiptId)) return current;

  const record = {
    receiptId: episode.receiptId,
    domain: episode.domain,
    key: typeof episode.key === 'string' ? episode.key : episode.action,
    action: episode.action,
    outcome: episode.outcome,
    context: episode.context && typeof episode.context === 'object' ? episode.context : {},
    cost: Number.isFinite(episode.cost) ? episode.cost : 0,
    duration: Number.isFinite(episode.duration) ? episode.duration : 0,
    at: now,
  };
  const episodes = [...current.episodes, record].slice(-episodeLimit);
  const facts = { ...current.facts };
  const domainRecords = Array.isArray(facts[episode.domain]) ? facts[episode.domain].slice() : [];
  const key = record.key + ':' + record.action;
  const index = domainRecords.findIndex(fact => fact.key === key);
  const prior = index >= 0 ? domainRecords[index] : {
    key, action: episode.action, successes: 0, failures: 0,
    utility: 0, confidence: 0, at: now,
  };
  const success = episode.outcome === 'done';
  const successes = prior.successes + (success ? 1 : 0);
  const failures = prior.failures + (success ? 0 : 1);
  const observations = successes + failures;
  const confidence = Math.min(1, observations / 5);
  const utility = (successes - failures) / observations;
  const next = { ...prior, successes, failures, utility, confidence, at: now };
  if (index >= 0) domainRecords[index] = next;
  else domainRecords.push(next);
  facts[episode.domain] = domainRecords.slice(-factLimit);
  const relationships = { ...current.relationships };
  const partnerSlot = episode.context?.partnerSlot;
  if (['social', 'cooperation'].includes(episode.domain) && typeof partnerSlot === 'string'
    && partnerSlot.length > 0) {
    const partner = relationships[partnerSlot] ?? { successes: 0, failures: 0, utility: 0, confidence: 0,
      receiptIds: [], at: now };
    if (!partner.receiptIds.includes(episode.receiptId)) {
      const successes = partner.successes + (success ? 1 : 0);
      const failures = partner.failures + (success ? 0 : 1);
      const observations = successes + failures;
      relationships[partnerSlot] = {
        ...partner,
        successes,
        failures,
        utility: (successes - failures) / observations,
        confidence: Math.min(1, observations / 3),
        receiptIds: [...partner.receiptIds, episode.receiptId].slice(-receiptLimit),
        at: now,
      };
    }
  }
  return { ...current, episodes, facts, relationships };
}

export function relationshipUtility(memory, partnerSlot) {
  if (!validMemory(memory)) return 0;
  const relationship = memory.relationships?.[partnerSlot];
  return relationship ? relationship.utility * relationship.confidence : 0;
}

export function learnedUtility(memory, domain, key, action) {
  if (!validMemory(memory)) return 0;
  const factKey = key + ':' + action;
  const fact = memory.facts[domain]?.find(record => record.key === factKey);
  return fact ? fact.utility * fact.confidence : 0;
}

export function learnedGoalUtility(memory, domain, goal) {
  if (!validMemory(memory)) return 0;
  const prefix = goal + ':';
  let best = 0;
  for (const fact of memory.facts[domain] ?? []) {
    if (fact.key.startsWith(prefix)) {
      const value = fact.utility * fact.confidence;
      if (Math.abs(value) > Math.abs(best)) best = value;
    }
  }
  for (const skill of memory.skills) {
    if (skill.sequence.includes(goal) || skill.sequence.includes('move_to') && (goal === 'patrol' || goal === 'search_building')) {
      const value = skill.utility * skill.confidence;
      if (Math.abs(value) > Math.abs(best)) best = value;
    }
  }
  return best;
}

export function rankWithExperience(candidates, memory, domain, keyFor, now = Date.now()) {
  return [...candidates].sort((first, second) => {
    const firstKey = keyFor(first);
    const secondKey = keyFor(second);
    const firstAction = typeof first === 'string' ? first : first.action;
    const secondAction = typeof second === 'string' ? second : second.action;
    const firstUtility = learnedUtility(memory, domain, firstKey, firstAction);
    const secondUtility = learnedUtility(memory, domain, secondKey, secondAction);
    return secondUtility - firstUtility;
  });
}

export function developedProfile(profile, memory) {
  if (!profile?.ratings || !profile?.traits || !validMemory(memory)) return profile;
  const bounded = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
  const utility = domain => (memory.facts[domain] ?? []).reduce((sum, fact) =>
    sum + fact.utility * fact.confidence, 0);
  const ratings = { ...profile.ratings };
  const traits = { ...profile.traits };
  ratings.build = bounded(ratings.build + Math.round(utility('construction') * 2), 1, 5);
  ratings.explore = bounded(ratings.explore + Math.round(utility('navigation') * 2), 1, 5);
  ratings.social = bounded(ratings.social + Math.round(utility('cooperation') * 2), 1, 5);
  traits.curiosity = bounded(traits.curiosity + Math.round(utility('navigation') * 15), 0, 100);
  traits.sociability = bounded(traits.sociability + Math.round(utility('cooperation') * 15), 0, 100);
  traits.caution = bounded(traits.caution + Math.round(-utility('survival') * 10), 0, 100);
  return { ...profile, ratings, traits };
}

export function discoverSkill(memory, sequence, episode, now = Date.now()) {
  const current = normalizeExperientialMemory(memory);
  if (!Array.isArray(sequence) || sequence.length < 2 || sequence.length > 6
    || !sequence.every(action => allowedActions.has(action))
    || !episode?.receiptId || episode.outcome !== 'done') return current;

  const key = sequence.join('>');
  const skills = current.skills.slice();
  const index = skills.findIndex(skill => skill.key === key);
  const prior = index >= 0 ? skills[index] : {
    key, sequence, successes: 0, failures: 0, utility: 0, confidence: 0,
    receiptIds: [], at: now,
  };
  if (prior.receiptIds?.includes(episode.receiptId)) return current;
  const success = episode.outcome === 'done';
  const successes = prior.successes + (success ? 1 : 0);
  const failures = prior.failures + (success ? 0 : 1);
  const observations = successes + failures;
  const next = {
    ...prior,
    successes,
    failures,
    utility: (successes - failures) / observations,
    confidence: Math.min(1, observations / 3),
    receiptIds: [...(prior.receiptIds ?? []), episode.receiptId].slice(-receiptLimit),
    at: now,
  };
  if (index >= 0) skills[index] = next;
  else skills.push(next);
  return { ...current, skills: skills.slice(-skillLimit) };
}

export function transferSkill(sourceMemory, sourceSlot, recipientSlot, skillKey, receiptId, now = Date.now()) {
  const source = normalizeExperientialMemory(sourceMemory);
  const skill = source.skills.find(candidate => candidate.key === skillKey);
  if (!skill || skill.confidence < 1 / 3 || !sourceSlot || !recipientSlot
    || source.transfers.some(transfer => transfer.receiptId === receiptId)) return null;
  return {
    receiptId,
    sourceSlot,
    recipientSlot,
    skillKey,
    sequence: [...skill.sequence],
    confidence: skill.confidence,
    at: now,
  };
}

export function acceptTransferredSkill(recipientMemory, transfer) {
  const recipient = normalizeExperientialMemory(recipientMemory);
  if (!transfer?.receiptId || !transfer.skillKey || !Array.isArray(transfer.sequence)
    || !transfer.sequence.every(action => allowedActions.has(action))
    || recipient.transfers.some(record => record.receiptId === transfer.receiptId)) return recipient;
  const skill = {
    key: transfer.skillKey,
    sequence: [...transfer.sequence],
    successes: 0,
    failures: 0,
    utility: 0,
    confidence: Math.min(1, transfer.confidence * 0.75),
    receiptIds: [transfer.receiptId],
    at: transfer.at,
    provenance: {
      sourceSlot: transfer.sourceSlot,
      transferReceiptId: transfer.receiptId,
    },
  };
  const skills = [...recipient.skills.filter(candidate => candidate.key !== transfer.skillKey), skill].slice(-skillLimit);
  const transfers = [...recipient.transfers, transfer].slice(-16);
  return { ...recipient, skills, transfers };
}
