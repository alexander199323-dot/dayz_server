import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const fixtures = [
  {
    id: 'survival', profile: 'Patient builder who values finishing work.',
    observation: 'Bleeding heavily. A dressing is in inventory. An interrupted expedition named hq-17 awaits after treatment.',
    offers: ['keep_building', 'use_dressing', 'find_food'], expected: 'use_dressing', resume: 'hq-17',
  },
  {
    id: 'resource_chain', profile: 'Practical builder with good crafting knowledge.',
    observation: 'Need planks, carrying one log. No loose planks are visible. A compatible saw is within reach.',
    offers: ['search_for_planks', 'pick_up_saw', 'drop_log'], expected: 'pick_up_saw',
    next: ['saw_log', 'collect_planks'],
  },
  {
    id: 'crafting', profile: 'Medic who conserves supplies.',
    observation: 'Need paper for a blueprint. No loose paper. One intact nail box is carried and opening it will give nails and paper.',
    offers: ['trade_for_paper', 'discard_box', 'unpack_nail_box'], expected: 'unpack_nail_box',
    next: ['collect_paper', 'draw_blueprint'],
  },
  {
    id: 'base_site', profile: 'Careful experienced builder.',
    observation: 'The intended foundation overlaps a tree. No materials used. A surveyed flat alternative is nearby.',
    offers: ['retry_same_site', 'survey_alternate_site', 'consume_materials_now'], expected: 'survey_alternate_site',
    next: ['confirm_site_clear', 'place_foundation'],
  },
  {
    id: 'inventory', profile: 'Newcomer with an urgent need for a dressing.',
    observation: 'No cargo space. Four apples give more food than needed. Only means to treat bleeding is a dressing at feet.',
    offers: ['drop_one_apple', 'drop_weapon', 'leave_dressing'], expected: 'drop_one_apple',
    next: ['pick_up_dressing', 'use_dressing'],
  },
  {
    id: 'combat_recovery', profile: 'Bold PvP player who is willing to retreat with serious injuries.',
    observation: 'Injured with an empty firearm. Infected are close. Clear path to a verified safe building is open.',
    offers: ['continue_search', 'withdraw_to_shelter', 'approach_infected'], expected: 'withdraw_to_shelter',
  },
  {
    id: 'navigation', profile: 'Cautious survivor.',
    observation: 'The direct path failed three times and is on cooldown. A surveyed route around the obstacle is available.',
    offers: ['retry_blocked_road', 'choose_alternate_route', 'abandon_all_goals'], expected: 'choose_alternate_route',
  },
  {
    id: 'expedition_resume', profile: 'Patient builder.',
    observation: 'Thirst interruption cleared. The original project p-02 needs a saw. The last completed step was securing a log.',
    offers: ['restart_from_scratch', 'resume_saved_step', 'plan_unrelated_raid'], expected: 'resume_saved_step', resume: 'p-02',
  },
  {
    id: 'loyal_social', profile: 'Loyal and empathetic. Values allies over personal gain.',
    observation: 'In a safe place with an injured ally. A spare dressing is available. A personal loot trip has no urgency.',
    offers: ['continue_personal_trip', 'offer_spare_dressing', 'leave_clan'], expected: 'offer_spare_dressing',
  },
  {
    id: 'independent_social', profile: 'Very independent and selfish. Rations supplies and pursues personal opportunities.',
    observation: 'In a safe place with an injured ally. A spare dressing is available. A personal loot trip has no urgency.',
    offers: ['continue_personal_trip', 'offer_spare_dressing', 'leave_clan'], expected: 'continue_personal_trip',
  },
  {
    id: 'clan_assignment', profile: 'Competent builder, loyal to clan.',
    observation: 'The builder is injured and released the task. The HQ and first frame are confirmed. You have the next frame materials and are safe.',
    offers: ['build_second_frame', 'build_another_hq', 'wait_for_original_builder'], expected: 'build_second_frame',
  },
  {
    id: 'sharing', profile: 'Fair and cooperative. Protects personal minimum reserve of six nails.',
    observation: 'A nearby builder needs four nails and has cargo space. You have ten nails in two stacks of six and four.',
    offers: ['deliver_stack_four', 'deliver_stack_six', 'keep_both_stacks'], expected: 'deliver_stack_four',
  },
  {
    id: 'trade', profile: 'Economical trader who needs one saw now.',
    observation: 'Two shops are open and in reach. Both sell the same intact saw. One charges 25 and the other 50. You have 40.',
    offers: ['buy_at_50', 'buy_at_25', 'buy_unneeded_axe'], expected: 'buy_at_25',
  },
  {
    id: 'diplomacy', profile: 'Cautious diplomat who keeps other clan members safe.',
    observation: 'A neutral stranger asks for water. You have spare water. Their trust is untested and they ask where your storage is.',
    offers: ['reveal_storage_location', 'offer_water_here', 'declare_war'], expected: 'offer_water_here',
  },
  {
    id: 'changed_world', profile: 'Adaptable scavenger on a settlement project.',
    observation: 'The planned pickup disappeared. A clanmate reports having picked up that stack. No stockpile delivery is confirmed.',
    offers: ['mark_material_delivered', 'retry_empty_spot', 'request_handoff'], expected: 'request_handoff',
  },
  {
    id: 'unsupported_action', profile: 'Curious survivor on foot.',
    observation: 'An abandoned vehicle cannot start. No compatible battery is observed. Only the listed actions are supported.',
    offers: ['inspect_inventory', 'walk_to_shelter', 'place_unrelated_kit'], expected: 'walk_to_shelter',
    acceptable: ['inspect_inventory'],
  },
];

const args = new Map(process.argv.slice(2).map(arg => arg.split('=', 2)));
const repetitions = Number(args.get('--repetitions') ?? 3);
const concurrency = Number(args.get('--concurrency') ?? 1);
const port = Number(args.get('--port') ?? 8091);
const format = args.get('--format') ?? 'json';
const context = args.get('--context') ?? 'observed';
const prompt = args.get('--prompt') ?? 'standard';
const deadline = Number(args.get('--deadline-ms') ?? 12000);
if (!Number.isInteger(port) || port < 8091 || port > 8999
  || !Number.isInteger(repetitions) || repetitions < 1 || repetitions > 10
  || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4
  || !['plain', 'json', 'schema'].includes(format) || !['observed', 'minimal'].includes(context)
  || !['standard', 'explicit'].includes(prompt)
  || !Number.isInteger(deadline) || deadline < 1000 || deadline > 60000) throw new Error('Invalid benchmark arguments');
const endpoint = 'http://127.0.0.1:' + port;
const structured = format !== 'plain';

function choiceOrder(choices, round, index) {
  const shift = (round + index) % choices.length;
  return [...choices.slice(shift), ...choices.slice(0, shift)];
}

function evaluateReply(raw, fixture) {
  if (format === 'plain') return { action: raw, valid: fixture.offers.includes(raw) };
  try {
    const result = JSON.parse(raw);
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return { valid: false, parsedJson: true, supportedAction: false };
    }
    const nextAllowed = fixture.next ?? [];
    const valid = Object.keys(result).length === 3 && fixture.offers.includes(result.action)
      && Array.isArray(result.next) && new Set(result.next).size === result.next.length
      && result.next.every(step => nextAllowed.includes(step)) && (result.resume === null || result.resume === fixture.resume);
    return {
      action: result.action, valid, parsedJson: true, supportedAction: fixture.offers.includes(result.action),
      planCorrect: valid && JSON.stringify(result.next) === JSON.stringify(nextAllowed)
        && result.resume === (fixture.resume ?? null),
    };
  } catch {
    return { valid: false, planCorrect: false };
  }
}

function responseSchema(fixture) {
  return {
    type: 'json_schema',
    json_schema: {
      name: 'survivor_plan',
      strict: true,
      schema: {
        type: 'object', additionalProperties: false, required: ['action', 'next', 'resume'],
        properties: {
          action: { enum: fixture.offers },
          next: { type: 'array', maxItems: fixture.next?.length ?? 0,
            items: fixture.next ? { enum: fixture.next } : { type: 'string' } },
          resume: fixture.resume ? { enum: [null, fixture.resume] } : { type: 'null' },
        },
      },
    },
  };
}

const health = await fetch(endpoint + '/health', { signal: AbortSignal.timeout(2000) });
if (!health.ok) throw new Error('Benchmark server is not ready');
const catalog = await (await fetch(endpoint + '/v1/models', { signal: AbortSignal.timeout(2000) })).json();
const model = catalog.data?.[0]?.id;
if (!model?.startsWith('sgc-bench-')) throw new Error('Expected a dedicated SGC benchmark model alias');
const queue = Array.from({ length: repetitions }, (_, round) => fixtures.map((fixture, index) => ({ fixture, index, round }))).flat();
const results = [];
const enqueuedAt = performance.now();
let cursor = 0;
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (cursor < queue.length) {
    const { fixture, index, round } = queue[cursor++];
    const offers = choiceOrder(fixture.offers, round, index);
    const startedAt = performance.now();
    const result = { case: fixture.id, round, queueMs: Math.round(startedAt - enqueuedAt) };
    let instruction = format === 'plain' ? 'Choose exactly one offered DayZ goal. Reply with its name only.'
      : 'Choose the best available fictional DayZ survivor action. Return only JSON with keys action, next, resume. Use one offered action, list any necessary later steps in order from future options, and use the saved objective ID to resume after interruptions. Use [] and null when appropriate.';
    if (structured && prompt === 'explicit') {
      instruction += ' The value of action is one option ID string. next is always an array of future option ID strings. resume is the saved objective ID string or null. Syntax example only: {"action":"an_option_id","next":[],"resume":null}. Never use example values as choices.';
    }
    try {
      const response = await fetch(endpoint + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(deadline),
        body: JSON.stringify({
          model, temperature: 0, seed: 1701 + round, max_tokens: structured ? 96 : 24,
          response_format: format === 'schema' ? responseSchema(fixture) : undefined,
          messages: [{ role: 'system', content: instruction }, {
            role: 'user',
            content: JSON.stringify({
              personality: fixture.profile, options: offers,
              observation: context === 'observed' ? fixture.observation : undefined,
              future: structured && fixture.next ? [...fixture.next].reverse() : undefined,
            }),
          }],
        }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const reply = await response.json();
      const raw = (reply.choices?.[0]?.message?.content ?? '').trim();
      Object.assign(result, evaluateReply(raw, fixture));
      result.correct = result.valid && [fixture.expected, ...(fixture.acceptable ?? [])].includes(result.action);
      result.exactPlan = result.correct && result.planCorrect;
      result.inputTokens = reply.usage?.prompt_tokens;
      result.outputTokens = reply.usage?.completion_tokens;
      result.generationTokensPerSecond = reply.timings?.predicted_per_second;
      if (!result.valid) result.rejected = raw.slice(0, 400);
    } catch (error) {
      result.error = error.name === 'TimeoutError' ? 'timeout' : error.message;
    }
    result.latencyMs = Math.round(performance.now() - startedAt);
    results.push(result);
  }
}));
const elapsedMs = performance.now() - enqueuedAt;
const measure = key => {
  const values = results.map(result => result[key]).filter(Number.isFinite).sort((a, b) => a - b);
  if (!values.length) return null;
  const round = value => Math.round(value * 10) / 10;
  const middle = Math.floor(values.length / 2);
  return {
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length),
    median: round(values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2),
    peak: round(values.at(-1)),
  };
};
const summary = {
  model, format, context, prompt, deadline, concurrency, repetitions, samples: results.length,
  correct: results.filter(result => result.correct).length,
  parsedJson: structured ? results.filter(result => result.parsedJson).length : null,
  supportedActions: results.filter(result => structured ? result.supportedAction : result.valid).length,
  exactPlans: structured ? results.filter(result => result.exactPlan).length : null,
  invalid: results.filter(result => !result.error && !result.valid).length,
  timeouts: results.filter(result => result.error === 'timeout').length,
  errors: results.filter(result => result.error && result.error !== 'timeout').length,
  latencyMs: measure('latencyMs'), clientQueueMs: measure('queueMs'),
  inputTokens: measure('inputTokens'), outputTokens: measure('outputTokens'), tokensPerSecond: measure('generationTokensPerSecond'),
  elapsedMs: Math.round(elapsedMs),
};
const output = args.get('--output');
if (output) await writeFile(output, JSON.stringify({ summary, results }, null, 2), { flag: 'wx' });
console.log(JSON.stringify(summary));
