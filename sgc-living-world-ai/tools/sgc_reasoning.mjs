import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { freemem } from 'node:os';

export async function loadReasoningSettings(environment = process.env) {
  const settings = JSON.parse(await readFile(new URL('../arena/sgc-reasoning.json', import.meta.url), 'utf8'));
  if (environment.SGC_REASONING_MODE) settings.mode = environment.SGC_REASONING_MODE;
  if (environment.SGC_REASONING_HOST_GUARD === '1') settings.hostMemory.enabled = true;
  if (environment.SGC_PRIMARY_URL) settings.primary.url = environment.SGC_PRIMARY_URL;
  settings.primary.key = environment.SGC_PRIMARY_KEY;
  return settings;
}

function backendSettings(name, config) {
  const url = new URL(config.url);
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
  const octets = url.hostname.split('.').map(Number);
  const privateIPv4 = octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n < 256)
    && (octets[0] === 10 || (octets[0] === 192 && octets[1] === 168)
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || !['http:', 'https:'].includes(url.protocol)
    || (!loopback && !(name === 'primary' && privateIPv4 && url.protocol === 'https:' && config.key))) {
    throw new Error(name + ' reasoning endpoint must be loopback or an authenticated private HTTPS address');
  }
  if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(config.model)
    || !Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 10000
    || !Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 4) {
    throw new Error('Invalid reasoning settings for ' + name);
  }
  const headers = { 'Content-Type': 'application/json' };
  if (config.key) headers.Authorization = 'Bearer ' + config.key;
  return { name, url: url.origin, alias: config.model, headers, timeoutMs: config.timeoutMs, concurrency: config.concurrency,
    active: 0, health: 'unknown', lastProbe: -Infinity, failures: 0, retryAt: 0 };
}

function validateSettings(settings) {
  const bounds = {
    coordinatorPort: [1024, 65535], concurrency: [1, 4], queueLimit: [0, 30],
    queueWaitMs: [20, 10000], requestsPerMinute: [1, 120], healthIntervalMs: [250, 120000],
    failureThreshold: [1, 5], cooldownMs: [250, 120000], maxContextBytes: [1000, 12000], maxOutputTokens: [16, 128],
  };
  for (const [name, [minimum, maximum]] of Object.entries(bounds)) {
    const value = settings[name];
    if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error('Invalid reasoning setting ' + name);
  }
  if (settings.version !== 1 || !['hybrid', 'local', 'rules'].includes(settings.mode)
    || !['primary', 'fallback'].includes(settings.routineBackend)) {
    throw new Error('Unsupported reasoning configuration');
  }
  if (settings.hostMemory !== undefined) {
    const { enabled, primaryMinMiB, fallbackMinMiB, recoveryMarginMiB } = settings.hostMemory ?? {};
    if (typeof enabled !== 'boolean' || ![primaryMinMiB, fallbackMinMiB, recoveryMarginMiB].every(Number.isSafeInteger)
      || fallbackMinMiB < 512 || recoveryMarginMiB < 128
      || primaryMinMiB <= fallbackMinMiB + recoveryMarginMiB || primaryMinMiB > 65536 || recoveryMarginMiB > 4096) {
      throw new Error('Invalid reasoning host memory settings');
    }
  }
}

function validDecision(task, maxContextBytes) {
  return typeof task?.slot === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(task.slot)
    && ['strategic', 'routine'].includes(task.priority)
    && Array.isArray(task.options) && task.options.length >= 2 && task.options.length <= 12
    && task.options.every(goal => typeof goal === 'string' && /^[a-z][a-z0-9_]{0,49}$/.test(goal))
    && new Set(task.options).size === task.options.length
    && typeof task.context === 'string' && Buffer.byteLength(task.context) <= maxContextBytes;
}

export function createReasoningRouter(settings, { onEvent = () => {}, fetchRequest = fetch, clock = Date.now,
  hostFreeMiB = () => Math.floor(freemem() / 1048576) } = {}) {
  validateSettings(settings);
  const backends = ['primary', 'fallback'].map(name => {
    const enabled = settings.mode === 'hybrid' || (settings.mode === 'local' && name === 'fallback');
    const inactive = { name, alias: settings[name]?.model, active: 0, health: 'disabled' };
    if (!enabled) return inactive;
    try {
      return backendSettings(name, settings[name]);
    } catch {
      inactive.health = 'invalid_configuration';
      onEvent({ event: 'model_health', backend: name, availability: inactive.health, at: clock() });
      return inactive;
    }
  });
  const waiting = [];
  const requests = [];
  let active = 0;
  let peakQueued = 0;
  let sequence = 0;
  const host = settings.hostMemory?.enabled ? settings.hostMemory : null;
  const memoryBlocked = { primary: false, fallback: false };
  let availableMiB = null;
  let nextHostCheck = -Infinity;

  function checkHost() {
    const now = clock();
    if (!host || now < nextHostCheck || settings.mode === 'rules') return;
    nextHostCheck = now + 5000;
    const available = hostFreeMiB();
    availableMiB = Number.isFinite(available) && available >= 0 ? available : null;
    for (const backend of backends) {
      if (!backend.url) continue;
      const name = backend.name;
      const minimum = name === 'primary' ? host.primaryMinMiB : host.fallbackMinMiB;
      const threshold = minimum + (memoryBlocked[name] ? host.recoveryMarginMiB : 0);
      const blocked = availableMiB === null || availableMiB < threshold;
      if (blocked === memoryBlocked[name]) continue;
      memoryBlocked[name] = blocked;
      onEvent({ event: 'model_host_memory', backend: name, availableMiB, blocked, at: now });
    }
  }

  const route = backend => memoryBlocked[backend.name] ? 'host_memory'
    : backend.retryAt > clock() ? 'cooldown' : backend.health;

  async function refresh() {
    checkHost();
    await Promise.all(backends.map(async backend => {
      const now = clock();
      if (!backend.url || memoryBlocked[backend.name] || now - backend.lastProbe < settings.healthIntervalMs) return;
      backend.lastProbe = now;
      let health = 'unavailable';
      try {
        const response = await fetchRequest(backend.url + '/health', {
          headers: backend.headers, redirect: 'error', signal: AbortSignal.timeout(Math.min(backend.timeoutMs, 800)),
        });
        if (response.ok && (await response.json()).status === 'ok') health = 'ready';
      } catch {
        // Connection and certificate failures are represented by the availability state.
      }
      if (health !== backend.health) onEvent({ event: 'model_health', backend: backend.name, availability: health, at: clock() });
      backend.health = health;
    }));
  }

  async function attempt(backend, task, queueMs) {
    backend.active++;
    const at = clock();
    const began = performance.now();
    let outcome = 'invalid';
    let usage;
    let tokensPerSecond;
    let goal;
    try {
      const response = await fetchRequest(backend.url + '/v1/chat/completions', {
        method: 'POST', headers: backend.headers, redirect: 'error', signal: AbortSignal.timeout(backend.timeoutMs),
        body: JSON.stringify({
          model: backend.alias, temperature: 0, max_tokens: settings.maxOutputTokens,
          messages: [
            { role: 'system', content: 'Choose one offered DayZ goal using only the supplied observations. Survival comes first. Persistent goals and gameplay execution are handled by the game planner. Reply with the requested JSON object. /no_think' },
            { role: 'user', content: JSON.stringify({ observation: task.context, allowed_goals: task.options }) },
          ],
          response_format: { type: 'json_schema', json_schema: { name: 'survivor_goal', strict: true, schema: {
            type: 'object', properties: { goal: { type: 'string', enum: task.options } },
            required: ['goal'], additionalProperties: false,
          } } },
        }),
      });
      if (!response.ok) {
        outcome = 'http_error';
      } else {
        const reply = await response.json();
        const content = reply.choices?.[0]?.message?.content;
        usage = reply.usage;
        tokensPerSecond = reply.timings?.predicted_per_second;
        if (reply.model === backend.alias && typeof content === 'string' && content.length <= 512) {
          const answer = JSON.parse(content);
          if (answer && Object.keys(answer).length === 1 && task.options.includes(answer.goal)) {
            goal = answer.goal;
            outcome = 'accepted';
          }
        }
      }
    } catch (error) {
      outcome = error.name === 'TimeoutError' ? 'timeout' : error instanceof SyntaxError ? 'invalid' : 'error';
    } finally {
      backend.active--;
    }
    if (outcome === 'accepted') {
      if (backend.failures >= settings.failureThreshold) {
        onEvent({ event: 'model_recovered', backend: backend.name, at: clock() });
      }
      backend.failures = 0;
      backend.retryAt = 0;
      backend.health = 'ready';
    } else if (++backend.failures >= settings.failureThreshold) {
      backend.retryAt = clock() + settings.cooldownMs;
      onEvent({ event: 'model_cooldown', backend: backend.name, outcome, at: clock() });
    }
    onEvent({ event: 'model_decision', slot: task.slot, backend: backend.name, model: backend.alias, at, outcome, queueMs,
      latencyMs: Math.round(performance.now() - began), promptTokens: usage?.prompt_tokens,
      completionTokens: usage?.completion_tokens, tokensPerSecond });
    return { goal, outcome };
  }

  async function run(task, queueMs) {
    const preferred = task.priority === 'strategic' || settings.routineBackend === 'primary' ? backends : [...backends].reverse();
    let reason;
    for (const backend of preferred) {
      if (backend.health === 'disabled') continue;
      checkHost();
      if (memoryBlocked[backend.name]) {
        reason ??= backend.name + '_host_memory';
        continue;
      }
      if (!backend.url || backend.health === 'unavailable' || backend.retryAt > clock()
        || backend.active >= (backend.failures >= settings.failureThreshold ? 1 : backend.concurrency)) {
        reason ??= backend.name + '_' + (backend.retryAt > clock() ? 'cooldown'
          : backend.health === 'ready' || backend.health === 'unknown' ? 'busy' : backend.health);
        continue;
      }
      const now = clock();
      while (requests.length && requests[0] <= now - 60000) requests.shift();
      if (requests.length >= settings.requestsPerMinute) {
        return { backend: 'rules', reason: reason ?? 'request_budget' };
      }
      requests.push(now);
      const result = await attempt(backend, task, queueMs);
      if (result.goal) return { goal: result.goal, backend: backend.name, model: backend.alias, reason };
      reason ??= backend.name + '_' + result.outcome;
    }
    return { backend: 'rules', reason: reason ?? 'backends_unavailable' };
  }

  function settle(job, result) {
    clearTimeout(job.timer);
    if (result.reason) onEvent({ event: 'model_fallback', slot: job.task.slot, ...result, at: clock() });
    job.resolve(result);
  }

  function pump() {
    while (active < settings.concurrency && waiting.length) {
      const job = waiting.shift();
      const now = clock();
      clearTimeout(job.timer);
      if (now - job.queuedAt >= settings.queueWaitMs) {
        settle(job, { backend: 'rules', reason: 'queue_expired' });
        continue;
      }
      active++;
      run(job.task, now - job.queuedAt)
        .catch(() => ({ backend: 'rules', reason: 'router_error' }))
        .then(result => {
          active--;
          settle(job, result);
          pump();
        });
    }
  }

  function decide(task) {
    if (!validDecision(task, settings.maxContextBytes)) return Promise.resolve({ backend: 'rules', reason: 'invalid_context' });
    if (settings.mode === 'rules') return Promise.resolve({ backend: 'rules', reason: 'rules_configured' });
    checkHost();
    return new Promise(resolve => {
      const job = { task, resolve, queuedAt: clock(), sequence: sequence++ };
      const isStrategic = request => Number(request.task.priority === 'strategic');
      if (active >= settings.concurrency && waiting.length >= settings.queueLimit) {
        const last = waiting.at(-1);
        if (!last || isStrategic(job) <= isStrategic(last)) {
          settle(job, { backend: 'rules', reason: 'queue_full' });
          return;
        }
        settle(waiting.pop(), { backend: 'rules', reason: 'queue_preempted' });
      }
      waiting.push(job);
      waiting.sort((a, b) => isStrategic(b) - isStrategic(a) || a.sequence - b.sequence);
      job.timer = setTimeout(() => {
        const index = waiting.indexOf(job);
        if (index < 0) return;
        waiting.splice(index, 1);
        settle(job, { backend: 'rules', reason: 'queue_expired' });
      }, settings.queueWaitMs);
      pump();
      peakQueued = Math.max(peakQueued, waiting.length);
    });
  }

  return { decide, refresh, available: () => backends.some(backend => ['unknown', 'ready'].includes(route(backend))), snapshot: () => ({
    mode: settings.mode, active, queued: waiting.length, peakQueued, inFlightLimit: settings.concurrency,
    ...(host && { hostFreeMiB: availableMiB }),
    backends: backends.map(backend => ({ id: backend.name, model: backend.alias,
      availability: route(backend), active: backend.active, retryAt: backend.retryAt || null })),
  }) };
}

export function serveReasoning(router, settings, slots) {
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method !== 'POST' || request.url !== '/decide') {
      response.writeHead(404).end('{}');
      return;
    }
    if (request.headers.origin || request.headers['content-type'] !== 'application/json') {
      response.writeHead(400).end('{}');
      return;
    }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > settings.maxContextBytes * 2 + 2048) {
          response.writeHead(413).end('{}');
          return;
        }
      }
      const task = JSON.parse(body);
      if (!slots.includes(task?.slot)) {
        response.writeHead(400).end('{}');
        return;
      }
      response.end(JSON.stringify(await router.decide(task)));
    } catch {
      response.writeHead(400).end('{}');
    }
  });
  server.listen(settings.coordinatorPort, '127.0.0.1');
  return server;
}
