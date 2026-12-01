import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportClientFrames } from './sgc_client_frame_report.mjs';

const header = 'Application,ProcessID,SwapChainAddress,CPUStartDateTime,DisplayedTime,MsCPUBusy,MsGPUBusy';
async function capture(t, rows, csvHeader = header, clock) {
  const directory = await mkdtemp(join(tmpdir(), 'sgc-frames-'));
  const file = join(directory, 'frames.csv');
  t.after(async () => {
    if (clock) await unlink(file + '.clock.json');
    await unlink(file);
    await rmdir(directory);
  });
  await writeFile(file, ['\uFEFF' + csvHeader, ...rows].join('\r\n'));
  if (clock) await writeFile(file + '.clock.json', JSON.stringify(clock));
  return file;
}

test('reports client stalls from the dominant displayed swap chain and separates CPU and GPU time', async t => {
  const file = await capture(t, [
    'DayZ_x64.exe,41,0x1,2026-11-26T22:10:00.001125Z,17,5,12',
    '"DayZ_x64.exe",41,0x2,2026-11-26T22:10:00.007Z,NA,2,1',
    '"An unrelated process, with a comma.exe",42,0x4,2026-11-26T22:10:00.008Z,900,900,900',
    'DayZ_x64.exe,41,0x1,2026-11-26T22:10:00.018125Z,18,6,13',
    'DayZ_x64.exe,41,0x1,2026-11-26T22:10:00.075125Z,57,8,11',
    'DayZ_x64.exe,41,0x1,2026-11-26T22:10:00.190250Z,NA,NA,NA',
  ]);
  const report = await reportClientFrames(file, 41);
  assert.equal(report.swapChain, '0x1');
  assert.equal(report.presents, 4);
  assert.equal(report.frameStartGapMs.over50, 2);
  assert.equal(report.frameStartGapMs.over100, 1);
  assert.equal(report.frameStartGapMs.max, 115.125);
  assert.equal(report.displayedMs.count, 3);
  assert.equal(report.cpuBusyMs.p50, 6);
  assert.equal(report.gpuBusyMs.p95, 13);
});

test('maps raw QPC frames to paired UTC and ignores rows from other processes and capture ranges', async t => {
  const epochMs = Date.parse('2026-11-07T08:10:00.000Z');
  const clock = { schemaVersion: 1, clientPid: 41, frequency: 10_000_000,
    start: { counter: 1_000_000, epochMs, spanMs: 0.02 },
    end: { counter: 3_000_000, epochMs: epochMs + 200, spanMs: 0.04 } };
  const file = await capture(t, [
    'DayZ_x64.exe,41,0x1,900000,17,5,12',
    'DayZ_x64.exe,41,0x1,1100000,17,5,12',
    'DayZ_x64.exe,41,0x1,1702500,17,5,12',
    'DayZ_x64.exe,42,0x1,2000000,17,5,12',
    'DayZ_x64.exe,41,0x1,3000001,17,5,12',
  ], header.replace('CPUStartDateTime', 'CPUStartQPC'), clock);
  const report = await reportClientFrames(file, undefined, { includeTimeline: true, localOffset: '+02:00' });
  assert.equal(report.presents, 2);
  assert.equal(report.frameStartGapMs.max, 60.25);
  assert.deepEqual(report.timing, { source: 'windows-qpc', uncertaintyMs: 0.03 });
  assert.deepEqual(report.timeline, { from: epochMs + 10, until: epochMs + 70.25,
    slowGaps: [{ at: epochMs + 70.25, ms: 60.25 }] });
  await assert.rejects(reportClientFrames(file, 42), /PID mismatch/);
});

test('refuses to align a QPC capture across a material wall-clock change', async t => {
  const clock = { schemaVersion: 1, clientPid: 41, frequency: 10_000_000,
    start: { counter: 1_000_000, epochMs: 1000, spanMs: 0.02 },
    end: { counter: 3_000_000, epochMs: 1206, spanMs: 0.04 } };
  const file = await capture(t, [], header.replace('CPUStartDateTime', 'CPUStartQPC'), clock);
  await assert.rejects(reportClientFrames(file, 41), /clock changed/);
});

test('requires dated frames for the requested DayZ process', async t => {
  const file = await capture(t, [
    'DayZ_x64.exe,41,0x1,invalid,17,6,11',
    'DayZ_x64.exe,41,0x1,2026-11-26T22:10:00.010Z,18,7,12',
  ]);
  await assert.rejects(reportClientFrames(file, 41), /two dated DayZ client frames/);
  await assert.rejects(reportClientFrames(file, 81), /two dated DayZ client frames/);
});

test('reads current PresentMon busy columns and preserves ordered timestamps with a capture offset', async t => {
  const file = await capture(t, [
    'DayZ_x64.exe,41,0x1,2026-11-7 9:10:00.000000000,17,5,12',
    'DayZ_x64.exe,41,0x1,2026-11-7 9:10:00.016000000,18,6,13',
    'DayZ_x64.exe,41,0x1,2026-11-7 9:10:00.004000000,18,6,13',
    'DayZ_x64.exe,41,0x1,2026-11-7 9:10:00.066250000,18,7,14',
  ], 'Application,ProcessID,SwapChainAddress,CPUStartDateTime,DisplayedTime,CPUBusy,GPUBusy');
  const report = await reportClientFrames(file, 41, { includeTimeline: true, localOffset: '+01:00' });
  const start = Date.parse('2026-11-07T08:10:00.000Z');
  assert.deepEqual(report.timeline, { from: start, until: start + 66.25, slowGaps: [{ at: start + 66.25, ms: 50.25 }] });
  assert.equal(report.frameStartGapMs.count, 2);
  assert.equal(report.cpuBusyMs.max, 7);
  assert.equal(report.gpuBusyMs.max, 14);
});
