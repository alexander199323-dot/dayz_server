import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportClientFrames } from './sgc_client_frame_report.mjs';

const header = 'Application,ProcessID,SwapChainAddress,CPUStartDateTime,DisplayedTime,MsCPUBusy,MsGPUBusy';
async function capture(t, rows, csvHeader = header) {
  const directory = await mkdtemp(join(tmpdir(), 'sgc-frames-'));
  const file = join(directory, 'frames.csv');
  t.after(async () => {
    await unlink(file);
    await rmdir(directory);
  });
  await writeFile(file, ['\uFEFF' + csvHeader, ...rows].join('\r\n'));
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
