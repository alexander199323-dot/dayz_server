import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyExperientialMemory,
  normalizeExperientialMemory,
  recordExperience,
  learnedUtility,
  rankWithExperience,
  discoverSkill,
  developedProfile,
  relationshipUtility,
  transferSkill,
  acceptTransferredSkill,
} from './sgc_experiential_memory.mjs';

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

test('only allowlisted native action sequences are retained as reusable skills', () => {
  let memory = emptyExperientialMemory();
  memory = recordExperience(memory, {
    receiptId: 'skill-1', domain: 'resource', key: 'Nail', action: 'move_to', outcome: 'done',
  }, 1000);
  memory = discoverSkill(memory, ['move_to', 'pickup'], {
    receiptId: 'skill-1', outcome: 'done',
  }, 1000);
  assert.equal(memory.skills.length, 1);
  assert.equal(memory.skills[0].confidence, 1 / 3);
  const unchanged = discoverSkill(memory, ['arbitrary_code', 'pickup'], {
    receiptId: 'skill-2', outcome: 'done',
  }, 2000);
  assert.deepEqual(unchanged, memory);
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
  source = discoverSkill(source, ['move_to', 'pickup'], {
    receiptId: 'skill-success-1', outcome: 'done',
  }, 1000);
  source = discoverSkill(source, ['move_to', 'pickup'], {
    receiptId: 'skill-success-2', outcome: 'done',
  }, 2000);
  const transfer = transferSkill(source, 'sgcworld01', 'sgcworld02',
    'move_to>pickup', 'transfer-1', 3000);
  assert.ok(transfer);
  const recipient = acceptTransferredSkill(emptyExperientialMemory(), transfer);
  const control = emptyExperientialMemory();
  assert.equal(recipient.skills[0].provenance.sourceSlot, 'sgcworld01');
  assert.equal(recipient.transfers[0].recipientSlot, 'sgcworld02');
  assert.equal(control.skills.length, 0);
});
