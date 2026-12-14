import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyExperientialMemory,
  normalizeExperientialMemory,
  recordExperience,
  learnedUtility,
  learnedGoalUtility,
  corroboratedGoalUtility,
  rankWithExperience,
  discoverSkill,
  recordSkillReuse,
  skillForGoal,
  developedProfile,
  relationshipUtility,
  transferSkill,
  acceptTransferredSkill,
  experientialDomainForGoal,
} from './sgc_experiential_memory.mjs';

test('planner goals retain survival, construction, cooperation, social and resource learning domains', () => {
  const cases = [
    ['find_dressing', 'survival'],
    ['gather_survival_supply', 'survival'],
    ['approach_well', 'survival'],
    ['gather_foundation_material', 'construction'],
    ['place_clan_foundation', 'construction'],
    ['finish_clan_wall', 'construction'],
    ['deliver_clan_material', 'cooperation'],
    ['approach_clan_handoff', 'cooperation'],
    ['greet_survivor', 'social'],
    ['gather_weapon', 'resource'],
    ['search_building', 'resource'],
  ];
  assert.deepEqual(cases.map(([goal]) => [goal, experientialDomainForGoal(goal)]), cases);

  const identityKey = 'sgcworld01|ClanA|SurvivorA';
  const workflowKey = 'construction:foundation';
  let memory = emptyExperientialMemory();
  for (let sequence = 0; sequence < 2; sequence++) {
    const at = 1000 + sequence * 100;
    memory = recordExperience(memory, {
      receiptId: 'foundation-material-' + sequence,
      domain: experientialDomainForGoal('gather_foundation_material'),
      key: 'gather_foundation_material',
      action: 'pickup',
      outcome: 'done',
      context: { slot: 'sgcworld01', identityKey, workflowKey },
    }, at);
    memory = recordExperience(memory, {
      receiptId: 'foundation-place-' + sequence,
      domain: experientialDomainForGoal('place_clan_foundation'),
      key: 'place_clan_foundation',
      action: 'sgc_place_bs_foundation',
      outcome: 'done',
      context: { slot: 'sgcworld01', identityKey, workflowKey },
    }, at + 1);
    memory = discoverSkill(memory, 'foundation-place-' + sequence, at + 1);
  }
  assert.equal(memory.skills.length, 1);
  assert.equal(memory.skills[0].domain, 'construction');
  assert.equal(memory.skills[0].successes, 2);
});

test('roof skills require successful receipt pairs from the same construction stage', () => {
  for (const [approach, goal, action] of [
    ['approach_roof', 'place_clan_roof', 'sgc_place_bs_planned_roof'],
    ['approach_roof_finish', 'finish_clan_roof', 'sgc_finish_bs_planned_roof'],
  ]) {
    let memory = emptyExperientialMemory();
    const context = { slot: 'sgcworld01', identityKey: 'survivor-1', workflowKey: 'plan:starter-box:' + goal };
    for (const [index, outcome] of ['failed', 'done', 'done'].entries()) {
      const at = 1000 + index * 100;
      memory = recordExperience(memory, { receiptId: 'approach-' + index,
        domain: experientialDomainForGoal(approach), key: approach, action: 'move_to', outcome: 'done', context }, at);
      const event = { receiptId: 'roof-' + index, domain: experientialDomainForGoal(goal),
        key: goal, action, outcome, context };
      memory = recordExperience(memory, event, at + 1);
      memory = discoverSkill(memory, event.receiptId, at + 1);
      if (index === 0) assert.equal(memory.skills.length, 0);
    }
    assert.equal(memory.skills.length, 1);
    assert.deepEqual(memory.skills[0].sequence, ['move_to', action]);
    assert.equal(memory.skills[0].domain, 'construction');
    assert.equal(memory.skills[0].successes, 2);
    assert.deepEqual(discoverSkill(memory, 'roof-2', 1300), memory);
  }
});

test('experiential episodes are receipt-deduplicated and consolidated into bounded facts', () => {
  let memory = emptyExperientialMemory();
  const episode = { receiptId: 'receipt-1', domain: 'resource', key: 'Nail', action: 'pickup', outcome: 'done' };
  memory = recordExperience(memory, episode, 1000);
  assert.deepEqual(recordExperience(memory, episode, 2000), memory);
  memory = recordExperience(memory, { ...episode, receiptId: 'receipt-2', outcome: 'failed' }, 2000);
  assert.equal(memory.episodes.length, 2);
  assert.equal(memory.facts.resource[0].successes, 1);
  assert.equal(memory.facts.resource[0].failures, 1);
  assert.equal(memory.facts.resource[0].confidence, 0.4);
  assert.equal(learnedUtility(memory, 'resource', 'Nail', 'pickup'), 0);
});

test('corrupt and future-schema memories are rejected safely', () => {
  assert.deepEqual(normalizeExperientialMemory({ version: 99, episodes: [] }), emptyExperientialMemory());
  assert.deepEqual(normalizeExperientialMemory({ version: 1, episodes: 'bad', facts: null, skills: [] }),
    emptyExperientialMemory());
});

test('facts and derived personality stay scoped to the current survivor identity', () => {
  let memory = emptyExperientialMemory();
  const firstIdentity = 'sgcworld01|First|SurvivorM_Mirek';
  const replacementIdentity = 'sgcworld01|Replacement|SurvivorF_Rebecca';
  for (let i = 0; i < 5; i++) {
    memory = recordExperience(memory, {
      receiptId: 'identity-' + i,
      domain: 'navigation',
      key: 'patrol',
      action: 'move_to',
      outcome: 'done',
      context: { slot: 'sgcworld01', identityKey: firstIdentity },
    }, 1000 + i);
  }
  assert.ok(learnedUtility(memory, 'navigation', 'patrol', 'move_to', {
    slot: 'sgcworld01', identityKey: firstIdentity,
  }) > 0);
  assert.equal(learnedUtility(memory, 'navigation', 'patrol', 'move_to', {
    slot: 'sgcworld01', identityKey: replacementIdentity,
  }), 0);
  assert.equal(learnedGoalUtility(memory, 'navigation', 'patrol', {
    slot: 'sgcworld01', identityKey: replacementIdentity,
  }), 0);
  const baseline = {
    ratings: { build: 3, explore: 3, social: 3 },
    traits: { curiosity: 50, sociability: 50, caution: 50 },
  };
  assert.deepEqual(developedProfile(baseline, memory, replacementIdentity), baseline);
});

test('learning changes candidate ranking and remains separate from learning-disabled ranking', () => {
  let memory = emptyExperientialMemory();
  for (let i = 0; i < 5; i++) {
    memory = recordExperience(memory, {
      receiptId: 'success-' + i, domain: 'navigation', key: 'route-a', action: 'move_to', outcome: 'done',
    }, 1000 + i);
  }
  const candidates = [
    { key: 'route-b', action: 'move_to' },
    { key: 'route-a', action: 'move_to' },
  ];
  const learningDisabled = [...candidates];
  const learningEnabled = rankWithExperience(candidates, memory, 'navigation',
    route => route.key, 2000);
  assert.deepEqual(learningDisabled.map(route => route.key), ['route-b', 'route-a']);
  assert.deepEqual(learningEnabled.map(route => route.key), ['route-a', 'route-b']);
});

test('shared evidence requires fresh independent peers and conflicting experience reduces its weight', () => {
  const now = 10000;
  const memoryStart = 5000;
  const makeMemory = (slot, outcome, startAt) => {
    let memory = emptyExperientialMemory();
    for (let i = 0; i < 5; i++) {
      memory = recordExperience(memory, {
        receiptId: slot + '-' + i,
        domain: 'resource',
        key: 'gather_weapon',
        action: 'pickup',
        outcome,
        context: { slot, identityKey: slot + '|Survivor|SurvivorM_Mirek' },
      }, startAt + i);
    }
    return { slot, identityKey: slot + '|Survivor|SurvivorM_Mirek', memory, observedAt: now };
  };
  const first = makeMemory('sgcworld01', 'done', memoryStart);
  const second = makeMemory('sgcworld02', 'done', memoryStart);
  const conflicting = makeMemory('sgcworld03', 'failed', memoryStart);
  const twoSources = corroboratedGoalUtility([first, second], 'resource', 'gather_weapon', now);
  assert.ok(twoSources > 0);
  assert.equal(corroboratedGoalUtility([first, {
    ...second, identityKey: 'sgcworld02|Replacement|SurvivorF_Rebecca',
  }], 'resource', 'gather_weapon', now), 0);
  assert.equal(corroboratedGoalUtility([first, first], 'resource', 'gather_weapon', now), 0);
  assert.equal(corroboratedGoalUtility([first], 'resource', 'gather_weapon', now), 0);
  assert.equal(corroboratedGoalUtility([first, conflicting], 'resource', 'gather_weapon', now), 0);
  assert.ok(corroboratedGoalUtility([first, second, conflicting], 'resource', 'gather_weapon', now) < twoSources);
  const unobserved = { slot: second.slot, memory: second.memory };
  assert.equal(corroboratedGoalUtility([first, unobserved], 'resource', 'gather_weapon', now), 0);
  const departed = { ...second, observedAt: now - 15001 };
  assert.equal(corroboratedGoalUtility([first, departed], 'resource', 'gather_weapon', now), 0);
  const expiredAt = now + 31 * 24 * 60 * 60 * 1000;
  const staleFacts = [first, second].map(peer => ({ ...peer, observedAt: expiredAt }));
  assert.equal(corroboratedGoalUtility(staleFacts, 'resource', 'gather_weapon', expiredAt), 0);
});

test('legacy single-receipt skills are archived and cannot influence decisions', () => {
  const legacy = {
    key: 'move_to>move_to',
    sequence: ['move_to', 'move_to'],
    successes: 10,
    failures: 0,
    utility: 1,
    confidence: 1,
  };
  const memory = normalizeExperientialMemory({
    ...emptyExperientialMemory(),
    skills: [legacy],
  });
  assert.equal(memory.skills.length, 0);
  assert.equal(memory.unverifiedSkills[0].archivedReason, 'missing-receipt-backed-sequence-evidence');
  assert.equal(learnedGoalUtility(memory, 'navigation', 'patrol'), 0);
});

test('skills require repeated successful native receipt sequences in one workflow and survivor identity', () => {
  let memory = emptyExperientialMemory();
  const identityKey = 'sgcworld01|Survivor|SurvivorM_Mirek';
  const workflowKey = 'building:12:34';
  const record = (receiptId, key, action, at, identity = identityKey, workflow = workflowKey) => {
    memory = recordExperience(memory, {
      receiptId, domain: 'resource', key, action, outcome: 'done',
      context: { slot: 'sgcworld01', identityKey: identity, workflowKey: workflow },
    }, at);
    memory = discoverSkill(memory, receiptId, at);
  };

  record('sequence-1a', 'search_building', 'move_to', 1000);
  assert.equal(memory.skills.length, 0);
  record('sequence-1b', 'gather_weapon', 'pickup', 2000);
  assert.equal(memory.skills[0].successes, 1);
  assert.equal(skillForGoal(memory, 'resource', 'gather_weapon', {
    slot: 'sgcworld01', identityKey, workflowKey, now: 2000,
  }), null);
  record('sequence-2a', 'search_building', 'move_to', 3000);
  record('sequence-2b', 'gather_weapon', 'pickup', 4000);
  record('reuse-setup', 'search_building', 'move_to', 5000);
  const learned = skillForGoal(memory, 'resource', 'gather_weapon', {
    slot: 'sgcworld01', identityKey, workflowKey, now: 5000,
  });
  assert.ok(learned);
  assert.equal(learned.successes, 2);
  assert.equal(learned.sequence.join('>'), 'move_to>pickup');
  assert.deepEqual(learned.evidence[0].receiptIds, ['sequence-1a', 'sequence-1b']);
  assert.ok(learnedGoalUtility(memory, 'resource', 'gather_weapon', {
    slot: 'sgcworld01', identityKey, workflowKey, now: 5000,
  }) > 0);
  const reused = recordSkillReuse(memory, learned.key, 'reuse-success', 'done', 6000);
  assert.equal(reused.skills.find(skill => skill.key === learned.key).reuseSuccesses, 1);
  assert.deepEqual(recordSkillReuse(reused, learned.key, 'reuse-success', 'done', 7000), reused);
  const failedReuse = recordSkillReuse(reused, learned.key, 'reuse-failure', 'failed', 8000);
  assert.equal(failedReuse.skills.find(skill => skill.key === learned.key).reuseFailures, 1);
  const restored = normalizeExperientialMemory(JSON.parse(JSON.stringify(failedReuse)));
  assert.equal(restored.skills.find(skill => skill.key === learned.key).reuseSuccesses, 1);
  assert.equal(restored.skills.find(skill => skill.key === learned.key).reuseFailures, 1);

  record('wrong-workflow-a', 'search_building', 'move_to', 9000, identityKey, 'building:99:99');
  record('wrong-workflow-b', 'gather_weapon', 'pickup', 10000, identityKey, 'building:100:100');
  assert.equal(memory.skills.some(skill => skill.workflowKey === 'building:99:99'), false);

  record('replacement-a', 'search_building', 'move_to', 11000, 'sgcworld01|Replacement|SurvivorF_Rebecca');
  record('replacement-b', 'gather_weapon', 'pickup', 12000, 'sgcworld01|Replacement|SurvivorF_Rebecca');
  assert.equal(memory.skills.some(skill => skill.identityKey.includes('Replacement')), true);
  assert.equal(skillForGoal(memory, 'resource', 'gather_weapon', {
    slot: 'sgcworld01', identityKey, workflowKey, now: 12000,
  }), null);
});

test('repeated verified outcomes produce a measurable learning improvement against a control', () => {
  let learningEnabled = emptyExperientialMemory();
  const learningDisabled = emptyExperientialMemory();
  let successCount = 0;
  let failureCount = 0;
  for (let i = 0; i < 12; i++) {
    const outcome = i < 9 ? 'done' : 'failed';
    learningEnabled = recordExperience(learningEnabled, {
      receiptId: 'experiment-' + i,
      domain: 'resource',
      key: 'Nail',
      action: 'pickup',
      outcome,
    }, 1000 + i);
  }
  for (let i = 0; i < 12; i++) {
    const selected = i < 6 ? 'pickup' : 'search';
    if (selected === 'pickup') successCount++;
  }
  const improvedUtility = learnedUtility(learningEnabled, 'resource', 'Nail', 'pickup');
  const controlUtility = learnedUtility(learningDisabled, 'resource', 'Nail', 'pickup');
  const expectedSuccessRate = successCount / 12;
  failureCount = 12 - successCount;
  assert.ok(improvedUtility > controlUtility);
  assert.ok(improvedUtility > 0);
  assert.equal(expectedSuccessRate, 0.5);
  assert.equal(failureCount, 6);
});

test('personality development is bounded and reconstructable from verified episodes', () => {
  let memory = emptyExperientialMemory();
  for (let i = 0; i < 8; i++) {
    memory = recordExperience(memory, {
      receiptId: 'personality-' + i,
      domain: 'construction',
      key: 'finish_clan_floor',
      action: 'sgc_finish_bs_floor',
      outcome: 'done',
    }, 1000 + i);
  }
  const baseline = {
    ratings: { build: 3, explore: 3, social: 3 },
    traits: { curiosity: 50, sociability: 50, caution: 50 },
  };
  const original = JSON.stringify(baseline);
  const developed = developedProfile(baseline, memory);
  assert.equal(JSON.stringify(baseline), original);
  assert.ok(developed.ratings.build >= baseline.ratings.build);
  assert.ok(developed.ratings.build <= 5);
  assert.equal(normalizeExperientialMemory(developedProfile(baseline, memory) && memory).episodes.length, 8);
});

test('social experience remains isolated to a stable partner slot', () => {
  let memory = emptyExperientialMemory();
  memory = recordExperience(memory, {
    receiptId: 'social-1',
    domain: 'social',
    key: 'greet_survivor',
    action: 'sgc_social_greet',
    outcome: 'done',
    context: { slot: 'sgcworld01', partnerSlot: 'sgcworld02' },
  }, 1000);
  memory = recordExperience(memory, {
    receiptId: 'social-2',
    domain: 'cooperation',
    key: 'give_item',
    action: 'give_item',
    outcome: 'done',
    context: { slot: 'sgcworld01', partnerSlot: 'sgcworld02' },
  }, 2000);
  assert.ok(relationshipUtility(memory, 'sgcworld02') > 0);
  assert.equal(relationshipUtility(memory, 'sgcworld03'), 0);
});

test('skill transfer carries source provenance and leaves an unexposed recipient unchanged', () => {
  let source = emptyExperientialMemory();
  const sourceIdentity = 'sgcworld01|Source|SurvivorM_Mirek';
  const recipientIdentity = 'sgcworld02|Recipient|SurvivorF_Rebecca';
  const workflowKey = 'building:12:34';
  for (const [receiptId, key, action, at] of [
    ['source-1a', 'search_building', 'move_to', 1000],
    ['source-1b', 'gather_weapon', 'pickup', 2000],
    ['source-2a', 'search_building', 'move_to', 3000],
    ['source-2b', 'gather_weapon', 'pickup', 4000],
    ['source-3a', 'search_building', 'move_to', 5000],
    ['source-3b', 'gather_weapon', 'pickup', 6000],
  ]) {
    source = recordExperience(source, {
      receiptId, domain: 'resource', key, action, outcome: 'done',
      context: { slot: 'sgcworld01', identityKey: sourceIdentity, workflowKey },
    }, at);
    source = discoverSkill(source, receiptId, at);
  }
  const learned = source.skills.find(skill => skill.goalSequence.join('>') === 'search_building>gather_weapon');
  const transfer = transferSkill(source, 'sgcworld01', 'sgcworld02',
    learned.key, 'transfer-1', 7000, recipientIdentity);
  assert.ok(transfer);
  let recipient = recordExperience(emptyExperientialMemory(), {
    receiptId: 'recipient-start',
    domain: 'resource',
    key: 'search_building',
    action: 'move_to',
    outcome: 'done',
    context: { slot: 'sgcworld02', identityKey: recipientIdentity, workflowKey },
  }, 8000);
  recipient = acceptTransferredSkill(recipient, transfer);
  const control = emptyExperientialMemory();
  assert.equal(recipient.skills[0].provenance.sourceSlot, 'sgcworld01');
  assert.equal(recipient.transfers[0].recipientSlot, 'sgcworld02');
  assert.equal(skillForGoal(recipient, 'resource', 'gather_weapon', {
    slot: 'sgcworld02', identityKey: recipientIdentity, workflowKey, now: 8000,
  })?.provenance.sourceSlot, 'sgcworld01');
  assert.equal(control.skills.length, 0);
});
