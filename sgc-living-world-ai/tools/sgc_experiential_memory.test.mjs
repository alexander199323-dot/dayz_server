import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyExperientialMemory,
  normalizeExperientialMemory,
  recordExperience,
  learnedUtility,
  rankWithExperience,
  discoverSkill,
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
