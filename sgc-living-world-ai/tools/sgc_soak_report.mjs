import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { reportClientFrames } from './sgc_client_frame_report.mjs';
import { readFrameWindows, summarizeFrameWindows } from './sgc_performance_report.mjs';

const dayMs = 86400000;
const clockOf = line => line.match(/^\s*(\d{1,2}:\d{2}:\d{2}(?:\.\d+)?)/)?.[1];
const scriptLogName = /^script_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.log$/;

async function resolveCaptureLogs(start, profilePath) {
  const entries = await readdir(profilePath, { withFileTypes: true });
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  if (files.has(start.scriptLog) && files.has(start.rpt)) {
    return { scriptLog: start.scriptLog, rpt: start.rpt };
  }

  const [, date, hour, minute, second] = scriptLogName.exec(start.scriptLog);
  const expected = Date.parse(`${date}T${hour}:${minute}:${second}Z`);
  const candidates = [];
  for (let shift = 0; shift <= 5; shift++) {
    const logTime = new Date(expected + shift * 1000).toISOString();
    const stamp = logTime.slice(0, 10) + '_' + logTime.slice(11, 19).replaceAll(':', '-');
    const scriptLog = `script_${stamp}.log`;
    const rpt = `DayZServer_x64_${stamp}.RPT`;
    if (files.has(scriptLog) && files.has(rpt)) candidates.push({ scriptLog, rpt });
  }
  if (candidates.length !== 1) throw new Error('Cannot identify a unique DayZ script log and RPT for this capture.');
  return candidates[0];
}

function logClock(start) {
  const at = Date.parse(start);
  const initial = start.match(/T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/)?.[1];
  const milliseconds = clock => {
    const [hour, minute, second] = clock.split(':').map(Number);
    return (hour * 3600 + minute * 60 + second) * 1000;
  };
  if (!Number.isFinite(at) || !initial) throw new Error('Missing dated server start.');
  const midnight = at - milliseconds(initial);
  let latest = at;
  let offset = 0;
  return clock => {
    let instant = midnight + offset + milliseconds(clock);
    if (instant < latest - dayMs / 2) {
      offset += dayMs;
      instant += dayMs;
    } else if (offset && instant > latest + dayMs / 2) {
      instant -= dayMs;
    }
    latest = Math.max(latest, instant);
    return instant;
  };
}

const lines = path => createInterface({ input: createReadStream(path), crlfDelay: Infinity });
const round = value => Number(value.toFixed(2));

function distribution(values) {
  const data = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!data.length) return null;
  const pick = quantile => round(data[Math.ceil(quantile * data.length) - 1]);
  return { count: data.length, p50: pick(0.50), p95: pick(0.95), max: pick(1), min: round(data[0]) };
}

function memoryChange(samples, key) {
  const data = samples.filter(row => Number.isFinite(row[key]));
  if (data.length < 2) return null;
  const first = data[0][key];
  const last = data.at(-1)[key];
  return { first, last, change: last - first, min: Math.min(...data.map(row => row[key])), max: Math.max(...data.map(row => row[key])) };
}

function memoryRatePerHour(samples, key) {
  const data = samples.filter(row => Number.isFinite(row[key]));
  if (data.length < 2) return null;
  for (const clock of ['elapsed', 'uptime']) {
    if (!Number.isFinite(data[0][clock]) || !Number.isFinite(data.at(-1)[clock])) continue;
    const timed = data.filter(row => Number.isFinite(row[clock]));
    if (timed.some((row, index) => index > 0 && row[clock] <= timed[index - 1][clock])) return null;
    return round((data.at(-1)[key] - data[0][key]) * 3600 / (data.at(-1)[clock] - data[0][clock]));
  }
  return null;
}

function reportProcessIo(samples) {
  const fields = ['readMiBPerSecond', 'writeMiBPerSecond', 'pageFaultsPerSecond'];
  const summary = Object.fromEntries(fields.map(field => [field, distribution(samples.map(row => row.serverProcess?.[field]))]));
  return Object.values(summary).some(Boolean) ? summary : null;
}

function reportHostCounters(samples) {
  const processors = new Map();
  for (const sample of samples) {
    for (const { logicalId, busyPercent } of sample.hostCpu ?? []) {
      const readings = processors.get(logicalId) ?? [];
      readings.push(busyPercent);
      processors.set(logicalId, readings);
    }
  }
  const interfaces = samples.flatMap(sample => sample.hostNetwork ? [sample.hostNetwork] : []);
  if (!processors.size && !interfaces.length) return null;

  const totals = ['counterResets', 'packetsReceivedDiscarded', 'packetsOutboundDiscarded',
    'packetsReceivedErrors', 'packetsOutboundErrors'];
  return {
    logicalProcessors: Array.from(processors, ([id, readings]) => ({ id, busyPercent: distribution(readings) })),
    networkInterfaces: interfaces.length ? {
      bytesPerSecond: distribution(interfaces.map(row => row.bytesPerSecond)),
      interfaceCount: distribution(interfaces.map(row => row.interfaces)),
      ...Object.fromEntries(totals.map(field => [field, interfaces.reduce((sum, row) => sum + (row[field] ?? 0), 0)])),
    } : null,
  };
}

function correlate(windows, xKey, yKey) {
  const points = windows.map(row => [xKey(row), yKey(row)]).filter(pair => pair.every(Number.isFinite));
  if (points.length < 3) return null;
  const means = [0, 1].map(column => points.reduce((sum, point) => sum + point[column], 0) / points.length);
  const centered = points.map(([x, y]) => [x - means[0], y - means[1]]);
  const cross = centered.reduce((sum, [x, y]) => sum + x * y, 0);
  const magnitude = [0, 1].map(column => centered.reduce((sum, point) => sum + point[column] ** 2, 0));
  const divisor = Math.sqrt(magnitude[0] * magnitude[1]);
  return divisor ? round(cross / divisor) : null;
}

function firstWindowEndingAtOrAfter(windows, at) {
  let first = 0;
  let last = windows.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (windows[middle].until < at) first = middle + 1;
    else last = middle;
  }
  return first;
}

function windowAt(windows, at) {
  const window = windows[firstWindowEndingAtOrAfter(windows, at)];
  if (window && at > window.from) return window;
}

function worstGapRange(frame, from, until) {
  const offset = frame.worstGapEndOffsetMs;
  if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(frame.maxGapMs) || frame.maxGapMs <= 0
    || offset + frame.maxGapMs > until - from + 1) return null;
  const end = until - offset;
  return { from: Math.max(from, end - frame.maxGapMs), until: end, terrainWarnings: 0, physicsErrors: 0, expansionStorageHitches: 0 };
}

function countWorstGapEvent(window, at, kind) {
  const gap = window.worstGap;
  if (gap && at > gap.from && at <= gap.until) gap[kind]++;
}

function pairClientWindows(client, timeline, windows) {
  const uncertaintyMs = client.timing?.uncertaintyMs ?? 0;
  const pairs = windows
    .filter(window => window.from >= timeline.from + uncertaintyMs && window.until <= timeline.until - uncertaintyMs)
    .map(({ from, until, over50, over100, maxGapMs }) => ({ from, until,
      server: { over50, over100, maxGapMs }, client: { over50: 0, over100: 0, ambiguous50: 0, ambiguous100: 0 } }));

  for (const gap of timeline.slowGaps) {
    const earliest = gap.at - uncertaintyMs;
    const latest = gap.at + uncertaintyMs;
    const firstWindow = windowAt(pairs, earliest);
    if (firstWindow && firstWindow === windowAt(pairs, latest)) {
      firstWindow.client.over50++;
      if (gap.ms >= 100) firstWindow.client.over100++;
      continue;
    }
    if (!uncertaintyMs) continue;
    for (let index = firstWindowEndingAtOrAfter(pairs, earliest); index < pairs.length; index++) {
      const { from, client } = pairs[index];
      if (latest <= from) break;
      client.ambiguous50++;
      if (gap.ms >= 100) client.ambiguous100++;
    }
  }

  const countWindows = (threshold, ambiguousThreshold) => {
    const counts = { both: 0, serverOnly: 0, clientOnly: 0, neither: 0 };
    for (const window of pairs) {
      const server = window.server[threshold] > 0;
      const clientStalled = window.client[threshold] > 0;
      if (!clientStalled && window.client[ambiguousThreshold] > 0) counts.uncertain = (counts.uncertain ?? 0) + 1;
      else if (server && clientStalled) counts.both++;
      else if (server) counts.serverOnly++;
      else if (clientStalled) counts.clientOnly++;
      else counts.neither++;
    }
    return counts;
  };

  return { ...client, completePairedWindows: pairs.length, windowsAtLeast50Ms: countWindows('over50', 'ambiguous50'),
    windowsAtLeast100Ms: countWindows('over100', 'ambiguous100'),
    windows: pairs.map(({ from, until, ...window }) =>
      ({ from: new Date(from).toISOString(), until: new Date(until).toISOString(), ...window })) };
}

function workloadLabel(window, heartbeats, intervalSeconds) {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return 'unknown';

  const first = heartbeats.findLastIndex(row => row.uptime <= window.end - window.seconds);
  const last = heartbeats.findIndex(row => row.uptime >= window.end);
  if (first < 0 || last < first || heartbeats[last].uptime - heartbeats[first].uptime > 2 * intervalSeconds) {
    return 'unknown';
  }

  const { players, rustClient, diagnostic, localClient } = heartbeats[first];
  for (let index = first + 1; index <= last; index++) {
    const row = heartbeats[index];
    if (row.uptime <= heartbeats[index - 1].uptime || row.players !== players || row.rustClient !== rustClient
      || row.diagnostic !== diagnostic || row.localClient !== localClient) return 'unknown';
  }

  if (rustClient === true || diagnostic === true) return 'contended';
  if (rustClient !== false || diagnostic !== false) return 'unknown';
  if (Number.isInteger(players) && players > 0) return 'connected';
  if (players === 0 && localClient === false) return 'idle';
  return 'unknown';
}

export async function reportSoak(path, profilePath, { clientCsv, clientPid, clientOffset } = {}) {
  const raw = await readFile(path, 'utf8');
  const rows = raw.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const start = rows[0];
  const end = rows.at(-1);
  const samples = rows.filter(row => row.type === 'sample');
  if (start?.type !== 'start' || !samples.length
    || !scriptLogName.test(start.scriptLog)
    || start.rpt !== 'DayZServer_x64_' + start.scriptLog.slice(7, -4) + '.RPT') {
    throw new Error('Expected an SGC soak log with process samples and matching DayZ log names.');
  }
  const heartbeats = [];
  for (const row of samples) {
    if (!Number.isFinite(row.uptime)) continue;
    const previous = heartbeats.at(-1);
    // Legacy captures can begin with the previous process's frozen heartbeat.
    if (previous && row.uptime < previous.uptime) heartbeats.length = 0;
    heartbeats.push(row);
  }

  const logFiles = await resolveCaptureLogs(start, profilePath);
  const script = join(profilePath, logFiles.scriptLog);
  const first = heartbeats[0]?.uptime ?? null;
  const last = heartbeats.at(-1)?.uptime ?? null;
  const windows = [];
  const timingClock = logClock(start.serverStart);
  if (heartbeats.length >= 2 && last > first) {
    for await (const frame of readFrameWindows(script)) {
      if (frame.end > last) break;
      if (!frame.clock) continue;
      const until = timingClock(frame.clock);
      if (frame.end - frame.seconds < first) continue;
      const from = until - frame.seconds * 1000;
      windows.push({ ...frame, until, from, worstGap: worstGapRange(frame, from, until), clutter: 0, pond: 0, physicsErrors: 0,
        storageHitches: { count: 0, totalMs: 0, maxMs: 0 } });
    }
  }

  const lastRelevantLogTime = (windows.at(-1)?.until ?? Date.parse(samples.at(-1).at)) + 60000;
  const scriptClock = logClock(start.serverStart);
  let firstBridge;
  for await (const line of lines(script)) {
    const clock = clockOf(line);
    if (!clock) continue;
    const at = scriptClock(clock);
    if (at > lastRelevantLogTime) break;
    if (firstBridge === undefined && /\[IsuSurvivor\] bridge v[^ ]+ slot '.*' started/.test(line)) firstBridge = at;
    const ms = Number(line.match(/\[ExpansionEntityStorage\] HITCH: ([\d.]+)ms/)?.[1]);
    if (!Number.isFinite(ms)) continue;
    const window = windowAt(windows, at);
    if (!window) continue;
    window.storageHitches.count++;
    countWorstGapEvent(window, at, 'expansionStorageHitches');
    window.storageHitches.totalMs += ms;
    window.storageHitches.maxMs = Math.max(window.storageHitches.maxMs, ms);
  }
  const terrain = { clutter: 0, pond: 0, messageBytes: 0, peakPerSecond: 0,
    beforeFirstBridge: firstBridge === undefined ? null : { clutter: 0, pond: 0 }, firstWarning: null };
  const physics = { errors: 0, messageBytes: 0, layerMismatches: 0, beforeFirstBridge: firstBridge === undefined ? null : 0 };
  const mismatchCounts = new Map();
  const rptClock = logClock(start.serverStart);
  const warningSeconds = new Map();
  for await (const line of lines(join(profilePath, logFiles.rpt))) {
    const clock = clockOf(line);
    if (!clock) continue;
    const at = rptClock(clock);
    if (at > lastRelevantLogTime) break;
    const match = line.match(/Unknown object class '(clutter|pond)'/i);
    if (/\bPHYSICS\s+\(E\):/.test(line)) {
      if (at < firstBridge) physics.beforeFirstBridge++;
      const window = windowAt(windows, at);
      if (!window) continue;
      physics.errors++;
      physics.messageBytes += Buffer.byteLength(line);
      window.physicsErrors++;
      countWorstGapEvent(window, at, 'physicsErrors');
      const mismatch = line.match(/LODShape: '([^']+)' was instanced with interaction layer '([^']+)'.+attempt to load it with '([^']+)'/);
      if (mismatch) {
        const [, asset, originalLayer, requestedLayer] = mismatch;
        const key = JSON.stringify([asset, originalLayer, requestedLayer]);
        if (!mismatchCounts.has(key)) mismatchCounts.set(key, { asset, originalLayer, requestedLayer, count: 0 });
        mismatchCounts.get(key).count++;
        physics.layerMismatches++;
      }
      continue;
    }
    if (!match) continue;
    const type = match[1].toLowerCase();
    terrain.firstWarning ??= new Date(at).toISOString();
    if (at < firstBridge) terrain.beforeFirstBridge[type]++;
    const window = windowAt(windows, at);
    if (!window) continue;
    terrain[type]++;
    terrain.messageBytes += Buffer.byteLength(line);
    window[type]++;
    countWorstGapEvent(window, at, 'terrainWarnings');
    const second = Math.floor(at / 1000);
    const count = (warningSeconds.get(second) ?? 0) + 1;
    warningSeconds.set(second, count);
    terrain.peakPerSecond = Math.max(terrain.peakPerSecond, count);
  }

  const blocks = [];
  for (let from = first; from < last; from += 300) {
    const until = Math.min(last, from + 300);
    const subset = windows.filter(window => window.end > from && window.end <= until);
    const readings = heartbeats.filter(row => row.uptime >= from && row.uptime <= until);
    const serverProcess = reportProcessIo(readings);
    const rustReadings = readings.filter(row => typeof row.rustClient === 'boolean');
    blocks.push({ from, until, samples: readings.length, privateMiB: memoryChange(readings, 'privateMiB'),
      ...(serverProcess && { serverProcess }),
      ...(rustReadings.length > 0 && { rustClientSamples: rustReadings.filter(row => row.rustClient).length,
        rustStatusSamples: rustReadings.length }),
      warningCount: subset.reduce((sum, row) => sum + row.clutter + row.pond, 0), timings: await summarizeFrameWindows(subset) });
  }
  const timings = await summarizeFrameWindows(windows);
  const workloadWindows = new Map(['contended', 'connected', 'idle', 'unknown'].map(label => [label, []]));
  for (const window of windows) {
    const label = workloadLabel(window, heartbeats, start.intervalSeconds);
    workloadWindows.get(label).push(window);
  }
  const workloadTimings = [];
  for (const [label, subset] of workloadWindows) {
    if (subset.length) {
      workloadTimings.push({ label, count: subset.length, timings: await summarizeFrameWindows(subset) });
    }
  }
  const storage = windows.reduce((total, { storageHitches }) => ({
    count: total.count + storageHitches.count,
    totalMs: total.totalMs + storageHitches.totalMs,
    maxMs: Math.max(total.maxMs, storageHitches.maxMs),
  }), { count: 0, totalMs: 0, maxMs: 0 });
  const worstWindows = [...windows].sort((a, b) => b.maxGapMs - a.maxGapMs).slice(0, 5).map(window => ({
    until: new Date(window.until).toISOString(), uptime: window.end, maxGapMs: window.maxGapMs, over50: window.over50,
    maxBridgeBatchMs: window.maxBridgeMsPerFrame, maxNativeQueryMs: window.phases.nearby_query?.[2] ?? null,
    ...(window.worstGapWork && { worstGapWork: window.worstGapWork }),
    ...(window.worstGap && { worstGapLogEvents: { ...window.worstGap,
      from: new Date(window.worstGap.from).toISOString(), until: new Date(window.worstGap.until).toISOString() } }),
    terrainWarnings: window.clutter + window.pond,
    physicsErrors: window.physicsErrors,
    expansionStorageHitches: window.storageHitches.count,
  }));
  const processSamples = samples.filter(row => Number.isFinite(row.processAgeSeconds));
  const firstProcessAgeSeconds = processSamples[0]?.processAgeSeconds ?? null;
  const lastProcessAgeSeconds = processSamples.at(-1)?.processAgeSeconds ?? null;
  const privateMiB = memoryChange(samples, 'privateMiB');
  const sampledPlayers = samples.filter(row => Number.isInteger(row.players));
  const hostCounters = reportHostCounters(samples);
  const serverProcess = reportProcessIo(samples);
  const rustReadings = samples.filter(row => typeof row.rustClient === 'boolean');
  let clientComparison;
  if (clientCsv) {
    const localOffset = clientOffset ?? start.serverStart.match(/(Z|[+-]\d{2}:\d{2})$/)?.[1];
    const { timeline, ...client } = await reportClientFrames(clientCsv, clientPid, { includeTimeline: true, localOffset });
    clientComparison = pairClientWindows(client, timeline, windows);
  }
  return {
    pid: start.pid, pboSha256: start.pboSha256, logFiles, completed: end.type === 'end' && end.reason === 'duration',
    reason: end.type === 'end' ? end.reason : 'incomplete_capture', samples: samples.length, firstUptime: first, lastUptime: last,
    bridgeHeartbeatSamples: heartbeats.length, firstProcessAgeSeconds, lastProcessAgeSeconds,
    roster: distribution(samples.map(row => row.live)), humanPlayers: distribution(sampledPlayers.map(row => row.players)),
    localClientObserved: samples.some(row => row.localClient), diagnosticObserved: samples.some(row => row.diagnostic),
    ...(rustReadings.length > 0 && { rustClient: { observedSamples: rustReadings.filter(row => row.rustClient).length,
      statusSamples: rustReadings.length, privateMiB: distribution(rustReadings.map(row => row.rustPrivateMiB)),
      workingMiB: distribution(rustReadings.map(row => row.rustWorkingMiB)) } }),
    reuseMs: [...new Set(windows.map(row => row.nearbyReuseMs))],
    memory: { privateMiB, workingMiB: memoryChange(samples, 'workingMiB'), privateMiBPerHour: memoryRatePerHour(samples, 'privateMiB'),
      committedMiB: memoryChange(samples, 'committedMiB'), availableMiB: distribution(samples.map(row => row.availableMiB)) },
    io: { hardFaultReadOperationsPerSecond: distribution(samples.map(row => row.pageReadsPerSecond)),
      readsPerSecond: distribution(samples.map(row => row.diskReadsPerSecond)), writesPerSecond: distribution(samples.map(row => row.diskWritesPerSecond)),
      readMs: distribution(samples.map(row => row.avgDiskReadMs)), writeMs: distribution(samples.map(row => row.avgDiskWriteMs)),
      rptBytes: memoryChange(samples, 'rptBytes'), errorBytes: memoryChange(samples, 'errorBytes'),
      ...(serverProcess && { serverProcess }) },
    cpu: { serverCores: distribution(samples.map(row => row.serverCores)),
      hottestThreadCores: distribution(samples.map(row => row.busyThreads?.[0]?.cores)) },
    loopbackQuery: { replies: sampledPlayers.length, misses: samples.length - sampledPlayers.length,
      latencyMs: distribution(samples.map(row => row.loopbackQueryMs)) },
    collectorMs: distribution(samples.map(row => row.collectorMs)),
    terrain: { ...terrain, firstBridge: firstBridge === undefined ? null : new Date(firstBridge).toISOString(),
      warningCountVsMaxGap: correlate(windows, row => row.clutter + row.pond, row => row.maxGapMs),
      nativeQueryTimeVsMaxGap: correlate(windows, row => row.phases.nearby_query?.[1], row => row.maxGapMs) },
    physics: { ...physics, topLayerMismatches: [...mismatchCounts.values()].sort((a, b) => b.count - a.count).slice(0, 5),
      errorCountVsMaxGap: correlate(windows, row => row.physicsErrors, row => row.maxGapMs) },
    expansionStorage: { ...storage, totalMs: round(storage.totalMs), maxMs: round(storage.maxMs),
      hitchCountVsMaxGap: correlate(windows, row => row.storageHitches.count, row => row.maxGapMs) },
    timings, worstWindows, blocks, workloadTimings,
    ...(hostCounters && { hostCounters }),
    ...(clientComparison && { clientComparison }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, profilePath, clientCsv, pid, clientOffset] = process.argv;
  if (!path || !profilePath) {
    throw new Error('Usage: node tools/sgc_soak_report.mjs <soak.jsonl> <dayz-profiles-directory> [client.csv] [client-pid] [client-UTC-offset]');
  }
  console.log(JSON.stringify(await reportSoak(path, profilePath, { clientCsv, clientPid: Number(pid), clientOffset }), null, 2));
}
