import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const [path, minUptime = '0', maxUptime = 'Infinity'] = process.argv.slice(2);
const first = Number(minUptime);
const last = Number(maxUptime);
if (!path || !Number.isFinite(first) || !(last > first)) {
  throw new Error('Usage: node tools/sgc_performance_report.mjs <script-log> [first-uptime] [last-uptime]');
}

const phases = ['update', 'inventory', 'nearby', 'snapshot', 'bridge', 'nearby_query'];
const totals = new Map();
for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
  const start = line.indexOf('[SgcPerf] mode=');
  if (start === -1) continue;
  const row = Object.fromEntries([...line.slice(start).matchAll(/([a-z0-9_]+)=([^\s]+)/g)].map(([, key, value]) => [key, value]));
  const end = Number(row.uptime);
  const span = Number(row.seconds);
  if (end - span < first || end > last) continue;
  const histogram = row.gap_buckets.split(',').map(pair => pair.split(':').map(Number));
  if (histogram.reduce((sum, [, count]) => sum + count, 0) !== Number(row.frames)) {
    throw new Error('A frame histogram does not match its recorded sample count.');
  }
  const total = totals.get(row.mode) ?? {
    windows: 0, seconds: 0, frames: 0, over50: 0, over100: 0, maxGapMs: 0, maxTimesliceMs: 0,
    maxBridgeCallsPerFrame: 0, maxBridgeMsPerFrame: 0, histogram: new Map(),
    phases: Object.fromEntries(phases.map(phase => [phase, { calls: 0, totalMs: 0, maxMs: 0 }])),
  };
  total.windows++;
  total.seconds += span;
  total.frames += Number(row.frames);
  total.over50 += Number(row.over50);
  total.over100 += Number(row.over100);
  total.maxGapMs = Math.max(total.maxGapMs, Number(row.max_gap_ms));
  total.maxTimesliceMs = Math.max(total.maxTimesliceMs, Number(row.max_timeslice_ms));
  total.maxBridgeCallsPerFrame = Math.max(total.maxBridgeCallsPerFrame, Number(row.max_bridge_calls));
  total.maxBridgeMsPerFrame = Math.max(total.maxBridgeMsPerFrame, Number(row.max_bridge_ms));
  for (const [bucket, count] of histogram) {
    total.histogram.set(bucket, (total.histogram.get(bucket) ?? 0) + count);
  }
  for (const phase of phases) {
    if (phase === 'nearby_query' && !row[phase]) continue;
    const [calls, totalMs, maxMs] = row[phase].split(',').map(Number);
    const summary = total.phases[phase];
    summary.calls += calls;
    summary.totalMs += totalMs;
    summary.maxMs = Math.max(summary.maxMs, maxMs);
  }
  totals.set(row.mode, total);
}

if (totals.size === 0) throw new Error('No complete SGC performance windows in the requested uptime range.');
for (const [mode, { histogram, ...summary }] of totals) {
  const sorted = [...histogram].sort(([a], [b]) => a - b);
  const frameGapPercentilesMs = Object.fromEntries([50, 95, 99, 99.9].map(percentile => {
    const threshold = Math.ceil(summary.frames * percentile / 100);
    let count = 0;
    const [bucket] = sorted.find(([, n]) => (count += n) >= threshold);
    return [percentile, bucket === 250 ? '>=250' : bucket];
  }));
  for (const phase of Object.values(summary.phases)) {
    phase.meanMs = phase.calls ? Number((phase.totalMs / phase.calls).toFixed(3)) : null;
  }
  const gapsByThreshold = Object.fromEntries([17, 34].map(threshold => [
    threshold, sorted.filter(([bucket]) => bucket >= threshold).reduce((sum, [, count]) => sum + count, 0),
  ]));
  console.log(JSON.stringify({ mode, ...summary, framesPerSecond: Number((summary.frames / summary.seconds).toFixed(2)),
    frameGapPercentilesMs, gapsByThreshold }, null, 2));
}
