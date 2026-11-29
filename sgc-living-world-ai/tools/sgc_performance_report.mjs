import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const phases = ['update', 'inventory', 'nearby', 'snapshot', 'bridge', 'nearby_query'];
const phaseFields = [...phases, 'checkpoint', 'expansion_ce', 'snapshot_json', 'snapshot_io', 'nearby_reduced_radius_query'];
export async function* readFrameWindows(path, first = 0, last = Infinity) {
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    const start = line.indexOf('[SgcPerf] mode=');
    if (start === -1) continue;
    const row = Object.fromEntries([...line.slice(start).matchAll(/([a-z0-9_]+)=([^\s]+)/g)].map(([, key, value]) => [key, value]));
    const end = Number(row.uptime);
    const seconds = Number(row.seconds);
    if (end - seconds < first || end > last || !row.gap_buckets) continue;
    const histogram = row.gap_buckets.split(',').map(pair => pair.split(':').map(Number));
    if (histogram.reduce((sum, [, count]) => sum + count, 0) !== Number(row.frames)) {
      throw new Error('A frame histogram does not match its recorded sample count.');
    }
    yield {
      clock: line.match(/^\s*(\d{1,2}:\d{2}:\d{2}(?:\.\d+)?)/)?.[1],
      mode: row.mode, end, seconds, histogram, frames: Number(row.frames), over50: Number(row.over50), over100: Number(row.over100),
      maxGapMs: Number(row.max_gap_ms), maxTimesliceMs: Number(row.max_timeslice_ms),
      worstGapEndOffsetMs: row.worst_gap_end_offset_ms === undefined ? null : Number(row.worst_gap_end_offset_ms),
      maxBridgeCallsPerFrame: Number(row.max_bridge_calls), maxBridgeMsPerFrame: Number(row.max_bridge_ms),
      worstGapWork: row.worst_gap_bridge_calls === undefined ? null : {
        bridgeCalls: Number(row.worst_gap_bridge_calls), bridgeMs: Number(row.worst_gap_bridge_ms), nativeQueryMs: Number(row.worst_gap_query_ms),
        ...(row.worst_gap_before_mission_ms !== undefined && row.worst_gap_mission_parent_ms !== undefined && {
          beforeMissionMs: Number(row.worst_gap_before_mission_ms), missionParentMs: Number(row.worst_gap_mission_parent_ms),
        }),
        ...(row.worst_gap_expansion_ce_calls !== undefined && row.worst_gap_expansion_ce_ms !== undefined && {
          expansionCeCalls: Number(row.worst_gap_expansion_ce_calls), expansionCeMs: Number(row.worst_gap_expansion_ce_ms),
        }),
        ...(row.worst_gap_snapshot_ms !== undefined && row.worst_gap_snapshot_json_ms !== undefined
          && row.worst_gap_snapshot_io_ms !== undefined && {
          snapshotMs: Number(row.worst_gap_snapshot_ms), snapshotJsonMs: Number(row.worst_gap_snapshot_json_ms),
          snapshotIoMs: Number(row.worst_gap_snapshot_io_ms),
        }),
      },
      nearbyReuseMs: row.nearby_reuse_ms ? Number(row.nearby_reuse_ms) : null,
      phases: Object.fromEntries(phaseFields.filter(phase => row[phase]).map(phase => [phase, row[phase].split(',').map(Number)])),
    };
  }
}

export async function summarizeFrameWindows(windows) {
  const totals = new Map();
  for await (const window of windows) {
    const total = totals.get(window.mode) ?? {
      windows: 0, seconds: 0, frames: 0, over50: 0, over100: 0, maxGapMs: 0, maxTimesliceMs: 0,
      maxBridgeCallsPerFrame: 0, maxBridgeMsPerFrame: 0, histogram: new Map(), worstGapWork: null,
      phases: Object.fromEntries(phases.map(phase => [phase, { calls: 0, totalMs: 0, maxMs: 0 }])),
    };
    total.windows++;
    total.seconds += window.seconds;
    total.frames += window.frames;
    total.over50 += window.over50;
    total.over100 += window.over100;
    if (window.maxGapMs > total.maxGapMs) {
      total.maxGapMs = window.maxGapMs;
      total.worstGapWork = window.worstGapWork;
    }
    total.maxTimesliceMs = Math.max(total.maxTimesliceMs, window.maxTimesliceMs);
    total.maxBridgeCallsPerFrame = Math.max(total.maxBridgeCallsPerFrame, window.maxBridgeCallsPerFrame);
    total.maxBridgeMsPerFrame = Math.max(total.maxBridgeMsPerFrame, window.maxBridgeMsPerFrame);
    for (const [bucket, count] of window.histogram) {
      total.histogram.set(bucket, (total.histogram.get(bucket) ?? 0) + count);
    }
    for (const [phase, [calls, totalMs, maxMs]] of Object.entries(window.phases)) {
      const summary = total.phases[phase] ??= { calls: 0, totalMs: 0, maxMs: 0 };
      summary.calls += calls;
      summary.totalMs += totalMs;
      summary.maxMs = Math.max(summary.maxMs, maxMs);
    }
    totals.set(window.mode, total);
  }

  return Array.from(totals, ([mode, { histogram, worstGapWork, ...summary }]) => {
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
    return { mode, ...summary, framesPerSecond: Number((summary.frames / summary.seconds).toFixed(2)),
      frameGapPercentilesMs, gapsByThreshold, ...(worstGapWork && { worstGapWork }) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, minUptime = '0', maxUptime = 'Infinity'] = process.argv;
  const first = Number(minUptime);
  const last = Number(maxUptime);
  if (!path || !Number.isFinite(first) || !(last > first)) {
    throw new Error('Usage: node tools/sgc_performance_report.mjs <script-log> [first-uptime] [last-uptime]');
  }
  const summaries = await summarizeFrameWindows(readFrameWindows(path, first, last));
  if (!summaries.length) throw new Error('No complete SGC performance windows in the requested uptime range.');
  for (const summary of summaries) {
    console.log(JSON.stringify(summary, null, 2));
  }
}
