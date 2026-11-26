import assert from 'node:assert/strict';
import { agentProfile } from '../sgc_agent_profiles.mjs';
import { survivalGoal, survivalResponse, terminalReceipt } from '../sgc_agent_decisions.mjs';
import { updateGoalPlan } from '../sgc_goal_plan.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { snapshot, slot, intent, consumable, checkpoint, receiptId } = JSON.parse(input);
assert.ok(snapshot.npc.alive && !snapshot.npc.fighting);
assert.ok(['eat', 'drink'].includes(intent));
const vital = intent === 'eat' ? 'energy' : 'water';
const amount = snapshot.inventory.filter(item => item.classname === consumable)
  .reduce((sum, item) => sum + item.quantity, 0);
const condition = survivalResponse({ ...snapshot, now: Date.now() });
const observation = { projectId: 'fixture:settlement', stage: 'headquarters', missing: ['MetalPlate'], supported: true };
const profile = agentProfile(slot);
const now = Date.now();

if (!checkpoint) {
  assert.equal(survivalGoal(condition, new Map([['place_clan_hq', {}]])), intent);
  assert.ok(amount > 0);
  const active = updateGoalPlan(null, observation, profile, now - 1000);
  const plan = updateGoalPlan(active, { ...observation, interruption: condition.need }, profile, now);
  assert.equal(plan.status, 'suspended');
  console.log(JSON.stringify({ plan, beforeLevel: snapshot.npc[vital], beforeAmount: amount, action: condition.action.action }));
} else {
  assert.equal(terminalReceipt({ id: receiptId, goal: intent }, snapshot.command)?.status, 'done');
  assert.equal(snapshot.command.action, intent);
  assert.ok(snapshot.npc[vital] >= 1800 && snapshot.npc[vital] > checkpoint.beforeLevel);
  assert.ok(amount < checkpoint.beforeAmount);
  assert.equal(condition, null);
  assert.equal(checkpoint.plan.status, 'suspended');
  const original = structuredClone(checkpoint.plan);
  const plan = updateGoalPlan(checkpoint.plan, observation, profile, now);
  assert.equal(plan.status, 'active');
  for (const key of ['projectId', 'stage', 'startedAt', 'completed', 'missing']) assert.deepEqual(plan[key], original[key]);
  console.log(JSON.stringify({ case: `survival_${vital}`, receipt: receiptId, before: checkpoint.beforeLevel,
    after: snapshot.npc[vital], amountConsumed: checkpoint.beforeAmount - amount, resumedStage: plan.stage }));
}
