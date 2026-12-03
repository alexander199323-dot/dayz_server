const hour = 3600000;
const objectiveLifetime = 2 * hour;
const maxHistory = 12;
const stages = ['blueprint', 'headquarters', 'frames', 'floors'];

function transition(plan, status, reason, now) {
  if (plan.status === status) return;
  plan.status = status;
  plan.reason = reason;
  plan.history = [...plan.history.slice(1 - maxHistory), { status, reason, at: now }];
}

export function updateGoalPlan(previous, observation, profile, now) {
  const { projectId, stage, missing, interruption, supported } = observation;
  if (!stage && !previous) return null;
  if (!stage && supported && previous?.status === 'completed') return previous;
  const retryingRouteBudget = previous?.status === 'abandoned'
    && previous.reason === 'The route failure budget was exhausted.';
  if (previous?.status === 'abandoned' && previous.stage === stage && now < previous.retryAfter && !retryingRouteBudget) {
    return previous;
  }
  const continuing = previous?.projectId === projectId && previous.status !== 'abandoned' && previous.status !== 'completed';
  const plan = continuing ? previous : {
    projectId, objective: 'establish_settlement', stage, status: 'new', startedAt: now,
    failures: 0, completed: [], history: [],
  };
  if (stage && stage !== plan.stage) {
    plan.stage = stage;
    plan.startedAt = now;
    plan.failures = 0;
    plan.pausedMs = 0;
    transition(plan, 'new', 'Inventory or construction progress changed the next stage.', now);
  }
  plan.missing = [...missing];
  const index = Math.max(0, stages.indexOf(plan.stage));
  plan.completed = stages.slice(0, index);
  plan.remaining = stages.slice(index);
  if (!stage && supported) {
    plan.completed = [...stages];
    plan.remaining = [];
    transition(plan, 'completed', 'All currently supported construction stages are confirmed.', now);
    return plan;
  }
  const budget = 2 + profile.riskTolerance + Math.floor(profile.ratings.strategy / 2);
  const pausedAt = plan.status === 'suspended' ? (plan.history.at(-1)?.at ?? now) : now;
  const activeAge = Math.max(0, pausedAt - plan.startedAt - (plan.pausedMs ?? 0));
  if (!supported || plan.failures >= budget || activeAge >= objectiveLifetime) {
    plan.retryAfter = now + (35 - profile.riskTolerance * 4) * 60000;
    transition(plan, 'abandoned', !supported ? 'Construction requirements are unavailable.'
      : plan.failures >= budget ? 'The route failure budget was exhausted.' : 'The stage exceeded its time budget.', now);
  } else if (interruption) {
    transition(plan, 'suspended', interruption, now);
  } else if (plan.status === 'suspended') {
    plan.pausedMs = (plan.pausedMs ?? 0) + Math.max(0, now - pausedAt);
    transition(plan, 'active', 'Immediate needs cleared. Resuming the saved stage.', now);
  } else {
    transition(plan, 'active', 'The next construction stage is eligible.', now);
  }
  return plan;
}
