import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createReasoningRouter, loadReasoningSettings, serveReasoning } from './sgc_reasoning.mjs';

const baseline = { ...await loadReasoningSettings({ SGC_REASONING_MODE: 'hybrid' }), routineBackend: 'primary' };
const primary = baseline.primary.model;
const fallback = baseline.fallback.model;
const request = (slot, priority = 'routine') => ({
  slot, priority, options: ['patrol', 'search_building'], context: '{"purpose":"Find supplies"}',
});
const accepted = model => Response.json({ model, choices: [{ message: { content: '{"goal":"search_building"}' } }] });
const modelFrom = init => JSON.parse(init.body).model;

test('the preferred backend opens a circuit, falls back and recovers automatically', async () => {
  let time = 100000;
  let unreliable = true;
  const events = [];
  const seen = [];
  const router = createReasoningRouter(baseline, { clock: () => time, onEvent: event => events.push(event),
    fetchRequest: async (url, init) => {
      if (url.endsWith('/health')) return Response.json({ status: 'ok' });
      const model = modelFrom(init);
      seen.push(model);
      if (unreliable && model === primary) return new Response(null, { status: 503 });
      return accepted(model);
    },
  });
  await router.refresh();
  const first = await router.decide(request('one', 'strategic'));
  assert.equal(first.backend, 'fallback');
  assert.equal(first.reason, 'primary_http_error');
  await router.decide(request('two'));
  assert.equal(router.snapshot().backends[0].availability, 'cooldown');
  assert.equal((await router.decide(request('three'))).reason, 'primary_cooldown');
  assert.deepEqual(seen, [primary, fallback, primary, fallback, fallback]);
  unreliable = false;
  time += baseline.cooldownMs + 1;
  await router.refresh();
  assert.equal((await router.decide(request('four'))).backend, 'primary');
  assert.ok(events.some(event => event.event === 'model_recovered' && event.backend === 'primary'));
});

test('a slow request leaves the bounded queue available to higher priority work', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const seen = [];
  const router = createReasoningRouter({ ...baseline, concurrency: 1, queueLimit: 1 }, {
    fetchRequest: async (_url, init) => {
      const model = modelFrom(init);
      seen.push(model);
      if (seen.length === 1) await gate;
      return accepted(model);
    },
  });
  const first = router.decide(request('one'));
  const routine = router.decide(request('two'));
  const strategic = router.decide(request('three', 'strategic'));
  assert.deepEqual(await routine, { backend: 'rules', reason: 'queue_preempted' });
  assert.deepEqual(await router.decide(request('four')), { backend: 'rules', reason: 'queue_full' });
  assert.equal(router.snapshot().active, 1);
  assert.equal(router.snapshot().queued, 1);
  release();
  assert.equal((await first).model, primary);
  assert.equal((await strategic).model, primary);
  assert.deepEqual(seen, [primary, primary]);
  assert.equal(router.snapshot().active, 0);
});

test('invalid actions and timeouts fall through to deterministic planning', async () => {
  const events = [];
  const router = createReasoningRouter(baseline, {
    onEvent: event => events.push(event),
    fetchRequest: async (_url, init) => {
      if (modelFrom(init) === fallback) throw new DOMException('Deadline', 'TimeoutError');
      return Response.json({ model: primary, choices: [{ message: { content: '{"goal":"spawn","x":0}' } }] });
    },
  });
  assert.deepEqual(await router.decide(request('one')), { backend: 'rules', reason: 'primary_invalid' });
  assert.deepEqual(events.filter(event => event.event === 'model_decision').map(event => event.outcome), ['invalid', 'timeout']);
  const bad = { ...request('test'), context: 'x'.repeat(baseline.maxContextBytes + 1) };
  assert.equal((await router.decide(bad)).reason, 'invalid_context');
});

test('the opt-in memory guard falls back and requires extra headroom before recovery', async () => {
  const settings = await loadReasoningSettings({ SGC_REASONING_HOST_GUARD: '1', SGC_REASONING_MODE: 'hybrid' });
  let now = 100000;
  let free = settings.hostMemory.primaryMinMiB - 1;
  let measurements = 0;
  const events = [];
  const models = [];
  const router = createReasoningRouter(settings, {
    clock: () => now,
    hostFreeMiB: () => { measurements++; return free; },
    onEvent: event => events.push(event),
    fetchRequest: async (_url, init) => {
      const model = modelFrom(init);
      models.push(model);
      return accepted(model);
    },
  });
  const decide = () => router.decide(request('viktor', 'strategic'));
  assert.equal((await decide()).backend, 'fallback');
  assert.equal(router.snapshot().backends[0].availability, 'host_memory');
  assert.equal(router.snapshot().hostFreeMiB, free);
  free = settings.hostMemory.primaryMinMiB + 1;
  await decide();
  assert.equal(measurements, 1);
  now += 5000;
  assert.equal((await decide()).backend, 'fallback');
  free = settings.hostMemory.fallbackMinMiB - 1;
  now += 5000;
  assert.equal((await decide()).backend, 'rules');
  assert.equal(router.available(), false);
  free = settings.hostMemory.primaryMinMiB + settings.hostMemory.recoveryMarginMiB;
  now += 5000;
  assert.equal((await decide()).backend, 'primary');
  assert.deepEqual(models, [fallback, fallback, fallback, primary]);
  assert.deepEqual(events.filter(event => event.event === 'model_host_memory').map(({ backend, blocked }) =>
    [backend, blocked]), [['primary', true], ['fallback', true], ['primary', false], ['fallback', false]]);
});

test('expired requests leave the queue without using a backend slot', async () => {
  let now = 100000;
  let complete;
  const firstAnswer = new Promise(resolve => { complete = resolve; });
  let requests = 0;
  const router = createReasoningRouter({ ...baseline, concurrency: 1 }, { clock: () => now,
    fetchRequest: async () => {
      requests++;
      await firstAnswer;
      return accepted(primary);
    },
  });
  const first = router.decide(request('one'));
  const second = router.decide(request('two'));
  now += baseline.queueWaitMs + 1;
  complete();
  await first;
  assert.deepEqual(await second, { backend: 'rules', reason: 'queue_expired' });
  assert.equal(requests, 1);
});

test('a queued request reaches its deadline while inference is still running', async () => {
  let complete;
  const firstAnswer = new Promise(resolve => { complete = resolve; });
  const router = createReasoningRouter({ ...baseline, concurrency: 1, queueWaitMs: 20 }, {
    fetchRequest: async () => {
      await firstAnswer;
      return accepted(primary);
    },
  });
  const first = router.decide(request('one'));
  assert.deepEqual(await router.decide(request('two')), { backend: 'rules', reason: 'queue_expired' });
  assert.equal(router.snapshot().active, 1);
  assert.equal(router.snapshot().queued, 0);
  complete();
  assert.equal((await first).backend, 'primary');
});

test('retries consume the same model-call budget and it reopens after a minute', async () => {
  let time = 100000;
  const seen = [];
  const router = createReasoningRouter({ ...baseline, requestsPerMinute: 2 }, { clock: () => time,
    fetchRequest: async (_url, init) => {
      const model = modelFrom(init);
      seen.push(model);
      return seen.length === 1 ? new Response(null, { status: 503 }) : accepted(model);
    },
  });
  assert.equal((await router.decide(request('one'))).backend, 'fallback');
  assert.equal((await router.decide(request('two'))).reason, 'request_budget');
  assert.deepEqual(seen, [primary, fallback]);
  time += 60000;
  assert.equal((await router.decide(request('two'))).backend, 'primary');
});

test('the loopback coordinator accepts roster decisions and rejects foreign requests', async t => {
  const router = createReasoningRouter(baseline, { fetchRequest: async () => accepted(primary) });
  const server = serveReasoning(router, { ...baseline, coordinatorPort: 0 }, ['viktor']);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  assert.equal(server.address().address, '127.0.0.1');
  const url = 'http://127.0.0.1:' + server.address().port + '/decide';
  const submit = (slot, headers) => fetch(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(request(slot)) });
  assert.equal((await submit('viktor', { Origin: 'https://example.invalid' })).status, 400);
  assert.equal((await submit('unknown')).status, 400);
  assert.equal((await (await submit('viktor')).json()).model, primary);
});

test('invalid primary endpoints are isolated while the local fallback remains usable', async () => {
  const configured = url => ({ ...baseline, primary: { ...baseline.primary, url } });
  async function localOnly(url, key) {
    const settings = configured(url);
    settings.primary.key = key;
    const seen = [];
    const router = createReasoningRouter(settings, { fetchRequest: async (endpoint, init) => {
      seen.push(new URL(endpoint).origin);
      return endpoint.endsWith('/health') ? Response.json({ status: 'ok' }) : accepted(modelFrom(init));
    } });
    await router.refresh();
    assert.equal(router.snapshot().backends[0].availability, 'invalid_configuration');
    assert.equal((await router.decide(request('viktor'))).reason, 'primary_invalid_configuration');
    assert.deepEqual(seen, [baseline.fallback.url, baseline.fallback.url]);
  }
  await localOnly('https://8.8.8.8', 'fixture-only');
  await localOnly('http://192.168.1.4:8088', 'fixture-only');
  await localOnly('https://192.168.1.4:8088');
  const valid = configured('https://192.168.1.4:8088');
  valid.primary.key = 'fixture-only';
  assert.equal(createReasoningRouter(valid).snapshot().backends[0].availability, 'unknown');
});

test('the rollback modes use only the local model or only deterministic rules', async () => {
  const seen = [];
  const fetchRequest = async (url, init) => {
    seen.push(new URL(url).origin);
    return url.endsWith('/health') ? Response.json({ status: 'ok' }) : accepted(modelFrom(init));
  };
  const local = createReasoningRouter({ ...baseline, mode: 'local' }, { fetchRequest });
  await local.refresh();
  assert.equal((await local.decide(request('viktor', 'strategic'))).model, fallback);
  assert.equal(local.snapshot().backends[0].availability, 'disabled');
  assert.ok(local.available());
  const rules = createReasoningRouter({ ...baseline, mode: 'rules' }, { fetchRequest });
  await rules.refresh();
  assert.deepEqual(await rules.decide(request('viktor')), { backend: 'rules', reason: 'rules_configured' });
  assert.equal(rules.available(), false);
  assert.deepEqual(seen, [baseline.fallback.url, baseline.fallback.url]);
});
