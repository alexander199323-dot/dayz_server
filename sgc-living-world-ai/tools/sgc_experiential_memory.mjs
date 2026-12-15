export const EXPERIENCE_SCHEMA = 1;

const domainLimit = 24;
const episodeLimit = 48;
const factLimit = 24;
const skillLimit = 16;
const receiptLimit = 24;
const skillEvidenceWindowMs = 10 * 60 * 1000;
const sharedFactMaxAgeMs = 30 * 24 * 60 * 60 * 1000;
const peerPresenceMaxAgeMs = 15000;

const allowedActions = new Set([
  'move_to', 'patrol', 'pickup', 'give_item', 'wear', 'eat', 'drink',
  'sgc_pickup_firearm', 'sgc_pickup_ammunition', 'sgc_attach_weapon_item',
  'sgc_cut_spare_rags', 'sgc_stage_bs_wall_supply', 'sgc_finish_bs_floor',
  'sgc_place_bs_foundation', 'sgc_place_bs_headquarters',
  'sgc_place_bs_planned_wall', 'sgc_finish_bs_planned_wall',
  'sgc_place_bs_planned_roof', 'sgc_finish_bs_planned_roof',
]);

export function experientialDomainForGoal(goal) {
  if (goal.includes('survival') || goal.includes('dressing')
    || ['eat', 'drink', 'approach_well', 'drink_well'].includes(goal)) return 'survival';
  if (goal === 'greet_survivor') return 'social';
  if (goal.includes('wall') || goal.includes('floor') || goal.includes('foundation') || goal.includes('hq')
    || goal === 'approach_roof' || goal === 'approach_roof_finish'
    || goal.startsWith('place_clan_') || goal.startsWith('finish_clan_')) return 'construction';
  if (goal.includes('clan') || goal.includes('handoff') || goal.includes('deliver')) return 'cooperation';
  if (goal.startsWith('gather_') || goal.includes('resource')
    || ['pickup', 'search_building', 'seek_base_material', 'collect_recipe_output', 'unpack_resource_box'].includes(goal)) {
    return 'resource';
  }
  return 'navigation';
}

export function emptyExperientialMemory() {
  return { version: EXPERIENCE_SCHEMA, episodes: [], facts: {}, skills: [], unverifiedSkills: [],
    relationships: {}, transfers: [] };
}

function validMemory(memory) {
  return memory && memory.version === EXPERIENCE_SCHEMA
    && Array.isArray(memory.episodes) && memory.facts && typeof memory.facts === 'object' && !Array.isArray(memory.facts)
    && Array.isArray(memory.skills)
    && (memory.unverifiedSkills == null || Array.isArray(memory.unverifiedSkills))
    && (memory.relationships == null || (typeof memory.relationships === 'object' && !Array.isArray(memory.relationships)))
    && (memory.transfers == null || Array.isArray(memory.transfers));
}

function validEpisode(record) {
  return record && typeof record.receiptId === 'string' && typeof record.domain === 'string'
    && typeof record.action === 'string' && ['done', 'failed'].includes(record.outcome);
}

function validFact(record) {
  return record && typeof record.key === 'string' && typeof record.action === 'string'
    && Number.isInteger(record.successes) && record.successes >= 0
    && Number.isInteger(record.failures) && record.failures >= 0
    && Number.isFinite(record.utility) && Number.isFinite(record.confidence);
}

function validTransfer(transfer) {
  return transfer && typeof transfer.receiptId === 'string' && typeof transfer.sourceSlot === 'string'
    && typeof transfer.recipientSlot === 'string' && typeof transfer.skillKey === 'string';
}

export function supportsExperientialMemory(memory) {
  return validMemory(memory) && memory.episodes.every(validEpisode)
    && Object.values(memory.facts).every(records => Array.isArray(records) && records.every(validFact))
    && (memory.transfers == null || memory.transfers.every(validTransfer));
}

function validSkillEvidence(skill) {
  return skill && typeof skill.key === 'string' && Array.isArray(skill.sequence)
    && skill.sequence.length === 2 && skill.sequence.every(action => allowedActions.has(action))
    && Array.isArray(skill.goalSequence) && skill.goalSequence.length === skill.sequence.length
    && skill.goalSequence.every(goal => typeof goal === 'string' && goal.length > 0)
    && typeof skill.domain === 'string' && skill.domain.length > 0
    && typeof skill.workflowKey === 'string' && skill.workflowKey.length > 0
    && typeof skill.identityKey === 'string' && skill.identityKey.length > 0
    && typeof skill.ownerSlot === 'string' && skill.ownerSlot.length > 0
    && Number.isInteger(skill.successes) && skill.successes > 0
    && Number.isInteger(skill.failures) && skill.failures >= 0
    && Number.isFinite(skill.utility) && skill.utility >= -1 && skill.utility <= 1
    && Number.isFinite(skill.confidence) && skill.confidence >= 0 && skill.confidence <= 1
    && Array.isArray(skill.evidence) && skill.evidence.length > 0
    && skill.evidence.every(record => record && Array.isArray(record.receiptIds)
      && record.receiptIds.length === skill.sequence.length
      && record.receiptIds.every(receiptId => typeof receiptId === 'string' && receiptId.length > 0)
      && new Set(record.receiptIds).size === record.receiptIds.length
      && Array.isArray(record.actions) && record.actions.join('>') === skill.sequence.join('>')
      && Array.isArray(record.goals) && record.goals.join('>') === skill.goalSequence.join('>')
      && record.workflowKey === skill.workflowKey && record.identityKey === skill.identityKey
      && Number.isFinite(record.at));
}

export function normalizeExperientialMemory(memory) {
  if (!validMemory(memory)) return emptyExperientialMemory();
  const facts = {};
  for (const [domain, records] of Object.entries(memory.facts)) {
    if (!Array.isArray(records)) continue;
    facts[domain] = records.filter(validFact).slice(-factLimit);
  }
  const skills = [];
  const unverifiedSkills = Array.isArray(memory.unverifiedSkills) ? memory.unverifiedSkills.slice(-skillLimit) : [];
  for (const skill of memory.skills) {
    if (validSkillEvidence(skill)) {
      skills.push(skill);
    } else if (skill && typeof skill.key === 'string' && Array.isArray(skill.sequence)) {
      unverifiedSkills.push({ ...skill, archivedReason: 'missing-receipt-backed-sequence-evidence' });
    }
  }
  return {
    version: EXPERIENCE_SCHEMA,
    episodes: memory.episodes.filter(validEpisode).slice(-episodeLimit),
    facts,
    skills: skills.slice(-skillLimit),
    unverifiedSkills: unverifiedSkills.slice(-skillLimit),
    relationships: memory.relationships && typeof memory.relationships === 'object'
      ? memory.relationships : {},
    transfers: Array.isArray(memory.transfers)
      ? memory.transfers.filter(validTransfer).slice(-16)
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
  const identityKey = typeof record.context.identityKey === 'string' ? record.context.identityKey : undefined;
  const index = domainRecords.findIndex(fact => fact.key === key && fact.identityKey === identityKey);
  const prior = index >= 0 ? domainRecords[index] : {
    key, action: episode.action, identityKey, successes: 0, failures: 0,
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

export function learnedUtility(memory, domain, key, action, context = {}) {
  if (!validMemory(memory)) return 0;
  if (context.slot && !context.identityKey) return 0;
  const factKey = key + ':' + action;
  const fact = memory.facts[domain]?.find(record => record.key === factKey
    && (!context.slot || record.identityKey === context.identityKey));
  return fact ? fact.utility * fact.confidence : 0;
}

export function skillForGoal(memory, domain, goal, context = {}) {
  if (!validMemory(memory) || !goal || !context.slot || !context.identityKey || !context.workflowKey) return null;
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const latest = memory.episodes.at(-1);
  if (!latest || latest.outcome !== 'done' || !Number.isFinite(latest.at)
    || now < latest.at || now - latest.at > skillEvidenceWindowMs
    || latest.context?.slot !== context.slot
    || latest.context?.identityKey !== context.identityKey
    || latest.context?.workflowKey !== context.workflowKey) return null;
  for (const skill of memory.skills) {
    if (!validSkillEvidence(skill) || (domain && skill.domain !== domain) || skill.successes < 2
      || skill.confidence < 2 / 3 || skill.utility <= 0
      || skill.goalSequence[0] !== latest.key || skill.goalSequence[1] !== goal
      || skill.workflowKey !== context.workflowKey || skill.ownerSlot !== context.slot
      || skill.ownerIdentityKey !== context.identityKey) continue;
    return skill;
  }
  return null;
}

export function learnedGoalUtility(memory, domain, goal, context = {}) {
  if (!validMemory(memory)) return 0;
  if (context.slot && !context.identityKey) return 0;
  const prefix = goal + ':';
  let best = 0;
  for (const fact of memory.facts[domain] ?? []) {
    if (fact.key.startsWith(prefix) && (!context.slot || fact.identityKey === context.identityKey)) {
      const value = fact.utility * fact.confidence;
      if (Math.abs(value) > Math.abs(best)) best = value;
    }
  }
  const skill = skillForGoal(memory, domain, goal, context);
  if (skill) best = Math.max(best, skill.utility * skill.confidence);
  return best;
}

export function corroboratedGoalUtility(peers, domain, goal, now = Date.now()) {
  if (!Array.isArray(peers) || !domain || !goal || !Number.isFinite(now)) return 0;
  const prefix = goal + ':';
  const sources = new Set();
  const evidence = [];
  for (const peer of peers) {
    if (!peer || typeof peer.slot !== 'string' || !peer.slot || sources.has(peer.slot)) continue;
    if (typeof peer.identityKey !== 'string' || !peer.identityKey) continue;
    if (!Number.isFinite(peer.observedAt) || peer.observedAt > now
      || now - peer.observedAt > peerPresenceMaxAgeMs) continue;
    const memory = peer.memory;
    if (!validMemory(memory) || !Array.isArray(memory.facts[domain])) continue;
    const fact = memory.facts[domain].find(record =>
      record && typeof record.key === 'string' && record.key.startsWith(prefix)
      && record.identityKey === peer.identityKey
      && Number.isInteger(record.successes) && record.successes >= 0
      && Number.isInteger(record.failures) && record.failures >= 0
      && Number.isFinite(record.utility) && Number.isFinite(record.confidence));
    if (!fact || fact.successes + fact.failures < 3 || fact.confidence < 0.6
      || !Number.isFinite(fact.at) || fact.at > now + 300000 || now - fact.at > sharedFactMaxAgeMs) continue;
    sources.add(peer.slot);
    evidence.push(fact.utility * fact.confidence);
  }
  if (evidence.length < 2) return 0;
  const utility = evidence.reduce((sum, value) => sum + value, 0) / evidence.length;
  return utility > 0 ? utility * Math.min(1, evidence.length / 3) : 0;
}

export function rankWithExperience(candidates, memory, domain, keyFor, now = Date.now(), context = {}) {
  return [...candidates].sort((first, second) => {
    const firstKey = keyFor(first);
    const secondKey = keyFor(second);
    const firstAction = typeof first === 'string' ? first : first.action;
    const secondAction = typeof second === 'string' ? second : second.action;
    const firstUtility = learnedUtility(memory, domain, firstKey, firstAction, context);
    const secondUtility = learnedUtility(memory, domain, secondKey, secondAction, context);
    return secondUtility - firstUtility;
  });
}

export function developedProfile(profile, memory, identityKey) {
  if (!profile?.ratings || !profile?.traits || !validMemory(memory)) return profile;
  const bounded = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
  const utility = domain => (memory.facts[domain] ?? []).reduce((sum, fact) =>
    sum + (identityKey === undefined || fact.identityKey === identityKey ? fact.utility * fact.confidence : 0), 0);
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

export function discoverSkill(memory, receiptId, now = Date.now()) {
  const current = normalizeExperientialMemory(memory);
  const evidence = current.episodes.slice(-2);
  if (evidence.length !== 2 || evidence[1].receiptId !== receiptId
    || evidence.some(record => record.outcome !== 'done' || !allowedActions.has(record.action))
    || evidence[0].domain !== evidence[1].domain
    || evidence[0].receiptId === evidence[1].receiptId
    || evidence[0].action === evidence[1].action
    || evidence[0].key === evidence[1].key
    || !Number.isFinite(evidence[0].at) || !Number.isFinite(evidence[1].at)
    || evidence[1].at < evidence[0].at || evidence[1].at - evidence[0].at > skillEvidenceWindowMs) return current;
  const [first, second] = evidence;
  const workflowKey = first.context?.workflowKey;
  const identityKey = first.context?.identityKey;
  const ownerSlot = first.context?.slot;
  if (!workflowKey || workflowKey !== second.context?.workflowKey
    || !identityKey || identityKey !== second.context?.identityKey
    || !ownerSlot || ownerSlot !== second.context?.slot) return current;

  const sequence = evidence.map(record => record.action);
  const goalSequence = evidence.map(record => record.key);
  const key = JSON.stringify([workflowKey, identityKey, sequence, goalSequence]);
  const observation = {
    receiptIds: evidence.map(record => record.receiptId),
    actions: sequence,
    goals: goalSequence,
    workflowKey,
    identityKey,
    at: now,
  };
  const skills = current.skills.slice();
  const index = skills.findIndex(skill => skill.key === key);
  const prior = index >= 0 ? skills[index] : {
    key, domain: second.domain, sequence, goalSequence, workflowKey, identityKey,
    ownerSlot, ownerIdentityKey: identityKey,
    successes: 0, failures: 0, utility: 0, confidence: 0,
    reuseSuccesses: 0, reuseFailures: 0, reuseReceiptIds: [], evidence: [], at: now,
  };
  if (prior.evidence.some(record => record.receiptIds.join('>') === observation.receiptIds.join('>'))) return current;
  const successes = prior.successes + 1;
  const failures = prior.reuseFailures ?? 0;
  const reuseSuccesses = prior.reuseSuccesses ?? 0;
  const observations = successes + reuseSuccesses + failures;
  const next = {
    ...prior,
    successes,
    failures,
    reuseSuccesses,
    reuseFailures: failures,
    utility: (successes + reuseSuccesses - failures) / observations,
    confidence: Math.min(1, observations / 3),
    evidence: [...prior.evidence, observation].slice(-receiptLimit),
    at: now,
  };
  if (index >= 0) skills[index] = next;
  else skills.push(next);
  return { ...current, skills: skills.slice(-skillLimit) };
}

export function recordSkillReuse(memory, skillKey, receiptId, outcome, now = Date.now()) {
  const current = normalizeExperientialMemory(memory);
  if (!receiptId || !['done', 'failed'].includes(outcome)) return current;
  const index = current.skills.findIndex(skill => skill.key === skillKey && validSkillEvidence(skill));
  if (index < 0) return current;
  const prior = current.skills[index];
  if (prior.reuseReceiptIds?.includes(receiptId)) return current;
  const reuseSuccesses = (prior.reuseSuccesses ?? 0) + Number(outcome === 'done');
  const reuseFailures = (prior.reuseFailures ?? 0) + Number(outcome === 'failed');
  const observations = prior.successes + reuseSuccesses + reuseFailures;
  const skills = current.skills.slice();
  skills[index] = {
    ...prior,
    reuseSuccesses,
    reuseFailures,
    failures: reuseFailures,
    utility: (prior.successes + reuseSuccesses - reuseFailures) / observations,
    confidence: Math.min(1, observations / 3),
    reuseReceiptIds: [...(prior.reuseReceiptIds ?? []), receiptId].slice(-receiptLimit),
    at: now,
  };
  return { ...current, skills };
}

export function transferSkill(sourceMemory, sourceSlot, recipientSlot, skillKey, receiptId, now = Date.now(),
  recipientIdentityKey = null) {
  const source = normalizeExperientialMemory(sourceMemory);
  const skill = source.skills.find(candidate => candidate.key === skillKey);
  if (!skill || !validSkillEvidence(skill) || skill.successes < 2 || skill.confidence < 2 / 3
    || skill.ownerSlot !== sourceSlot || !skill.ownerIdentityKey || !recipientIdentityKey
    || !sourceSlot || !recipientSlot || !receiptId
    || source.transfers.some(transfer => transfer.receiptId === receiptId)) return null;
  return {
    receiptId,
    sourceSlot,
    recipientSlot,
    skillKey,
    sequence: [...skill.sequence],
    goalSequence: [...skill.goalSequence],
    domain: skill.domain,
    workflowKey: skill.workflowKey,
    identityKey: skill.identityKey,
    ownerIdentityKey: recipientIdentityKey,
    ownerSlot: sourceSlot,
    evidence: skill.evidence.map(record => ({ ...record, receiptIds: [...record.receiptIds],
      actions: [...record.actions], goals: [...record.goals] })),
    successes: skill.successes,
    failures: skill.failures,
    reuseSuccesses: skill.reuseSuccesses,
    reuseFailures: skill.reuseFailures,
    utility: skill.utility,
    confidence: skill.confidence,
    at: now,
  };
}

export function acceptTransferredSkill(recipientMemory, transfer, recipientIdentityKey = transfer?.ownerIdentityKey) {
  const recipient = normalizeExperientialMemory(recipientMemory);
  if (!transfer?.receiptId || !transfer.skillKey || !Array.isArray(transfer.sequence)
    || !Array.isArray(transfer.goalSequence) || !transfer.sequence.every(action => allowedActions.has(action))
    || !Array.isArray(transfer.evidence)
    || !transfer.sourceSlot || !transfer.recipientSlot || !transfer.workflowKey || !transfer.identityKey
    || recipient.transfers.some(record => record.receiptId === transfer.receiptId)) return recipient;
  const skill = {
    key: transfer.skillKey,
    sequence: [...transfer.sequence],
    goalSequence: [...transfer.goalSequence],
    domain: transfer.domain,
    workflowKey: transfer.workflowKey,
    identityKey: transfer.identityKey,
    ownerSlot: transfer.recipientSlot,
    ownerIdentityKey: recipientIdentityKey ?? null,
    evidence: transfer.evidence.map(record => ({ ...record, receiptIds: [...record.receiptIds],
      actions: [...record.actions], goals: [...record.goals] })),
    successes: transfer.successes,
    failures: transfer.failures,
    reuseSuccesses: transfer.reuseSuccesses,
    reuseFailures: transfer.reuseFailures,
    utility: transfer.utility,
    confidence: Math.min(1, transfer.confidence * 0.75),
    reuseReceiptIds: [],
    at: transfer.at,
    provenance: {
      sourceSlot: transfer.sourceSlot,
      transferReceiptId: transfer.receiptId,
    },
  };
  if (!validSkillEvidence(skill)) return recipient;
  const skills = [...recipient.skills.filter(candidate => candidate.key !== transfer.skillKey), skill].slice(-skillLimit);
  const transfers = [...recipient.transfers, transfer].slice(-16);
  return { ...recipient, skills, transfers };
}
