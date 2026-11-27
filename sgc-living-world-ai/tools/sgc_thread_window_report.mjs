import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const round = value => Number(value.toFixed(2));

export function summarizeThreads(records) {
  const start = records[0];
  const end = records.at(-1);
  const samples = records.filter(row => row.type === 'sample');
  if (start?.type !== 'start' || samples.length < 2) throw new Error('Expected two or more thread samples.');

  const threads = new Map();
  let previous = null;
  let maxSamplerGapMs = 0;
  for (const sample of samples) {
    const counters = new Map();
    if (previous) maxSamplerGapMs = Math.max(maxSamplerGapMs, sample.elapsedMs - previous.elapsedMs);
    for (const thread of sample.threads) {
      counters.set(thread.id, thread.cpuMs);
      const summary = threads.get(thread.id) ?? { id: thread.id, cpuMs: 0, samples: 0, states: {} };
      const before = previous?.counters.get(thread.id);
      if (Number.isFinite(before) && thread.cpuMs >= before) summary.cpuMs += thread.cpuMs - before;
      summary.samples++;
      const state = thread.wait ? thread.state + ':' + thread.wait : thread.state;
      summary.states[state] = (summary.states[state] ?? 0) + 1;
      threads.set(thread.id, summary);
    }
    previous = { elapsedMs: sample.elapsedMs, counters };
  }

  const durationMs = samples.at(-1).elapsedMs - samples[0].elapsedMs;
  return {
    pid: start.pid, firstAt: samples[0].at, lastAt: samples.at(-1).at, intervalMs: start.intervalMs,
    completed: end.type === 'end' && end.reason === 'duration',
    samples: samples.length, durationMs: round(durationMs), maxSamplerGapMs: round(maxSamplerGapMs),
    threads: [...threads.values()].sort((a, b) => b.cpuMs - a.cpuMs).map(thread => ({ ...thread, cpuMs: round(thread.cpuMs) })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node tools/sgc_thread_window_report.mjs <threads.jsonl>');
  const contents = await readFile(path, 'utf8');
  const report = summarizeThreads(contents.trim().split(/\r?\n/).map(JSON.parse));
  console.log(JSON.stringify(report, null, 2));
}
