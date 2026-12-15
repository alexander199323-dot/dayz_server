import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportSoak } from './sgc_soak_report.mjs';
import { summarizeThreads } from './sgc_thread_window_report.mjs';

test('finds a unique delayed log pair and counts warnings across midnight', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sgc-soak-test-'));
  const scriptLog = 'script_2026-11-26_23-59-01.log';
  const rpt = 'DayZServer_x64_2026-11-26_23-59-01.RPT';
  const competingLogs = ['script_2026-11-26_23-59-02.log', 'DayZServer_x64_2026-11-26_23-59-02.RPT'];
  const file = 'soak.jsonl';
  const mismatch = "   PHYSICS   (E): LODShape: 'dz\\walls\\gate.p3d' was instanced with interaction layer 'AI' but now there is an attempt to load it with 'CHARACTER'.";
  const physicsError = '   PHYSICS   (E): Failed to load a shape.';
  const performance = (clock, uptime, gap, work = '') => clock + ' SCRIPT : [SgcPerf] mode=staggered uptime=' + uptime
    + ' seconds=15 frames=10 over50=1 over100=0 max_gap_ms=' + gap
    + ' max_timeslice_ms=' + gap + ' max_bridge_calls=1 max_bridge_ms=5 nearby_reuse_ms=0'
    + work + ' update=1,0,0 inventory=1,0,0 nearby=1,4,4 snapshot=1,0,0 bridge=1,5,5 nearby_query=1,3,3 gap_buckets=1:9,' + gap + ':1';
  t.after(async () => {
    for (const path of [scriptLog, rpt, file, ...competingLogs]) {
      await unlink(join(dir, path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(dir);
  });
  await writeFile(join(dir, scriptLog), [
    "23:59:05.111 SCRIPT : [IsuSurvivor] bridge v0.14-sessionfix slot 'viktor' started",
    '23:59:08.000 SCRIPT : [ExpansionEntityStorage] HITCH: 100ms',
    '23:59:55.000 SCRIPT : [ExpansionEntityStorage] HITCH: 16ms',
    performance('23:59:59.000', 59, 60),
    ' 0:00:04.000 SCRIPT : [ExpansionEntityStorage] HITCH: 13ms',
    '00:00:12.970 SCRIPT : [ExpansionEntityStorage] HITCH: 18ms',
    performance('00:00:14.000', 74, 70, ' worst_gap_bridge_calls=1 worst_gap_bridge_ms=4 worst_gap_query_ms=3'
      + ' worst_gap_before_mission_ms=61 worst_gap_mission_parent_ms=2 worst_gap_end_offset_ms=1000 checkpoint=1,0.5,0.5'
      + ' worst_gap_expansion_ce_calls=2 worst_gap_expansion_ce_ms=8 expansion_ce=3,12,7'
      + ' worst_gap_snapshot_ms=1 worst_gap_snapshot_json_ms=0.4 worst_gap_snapshot_io_ms=0.6'
      + ' snapshot_json=1,0.4,0.4 snapshot_io=1,0.6,0.6 nearby_reduced_radius_query=1,3,3'),
    performance('00:00:29.000', 89, 60, ' worst_gap_end_offset_ms=15000'),
    '00:00:31.000 SCRIPT : [ExpansionEntityStorage] HITCH: 32ms',
  ].join('\n'));
  await writeFile(join(dir, rpt), [
    "23:59:01.000 ENTITY (W): Unknown object class 'clutter' stock.p3d",
    "23:59:02.000 ENTITY (W): Unknown object class 'pond' stock.p3d",
    '23:59:03.000' + mismatch,
    "23:59:59.000 ENTITY (W): Unknown object class 'clutter' stock.p3d",
    " 0:00:00.100 MAP    (I): Terrain loaded",
    "23:59:58.999 ENTITY (W): Unknown object class 'clutter' stock.p3d",
    ' 0:00:00.150' + mismatch,
    '00:00:00.300' + mismatch,
    "00:00:12.900 ENTITY (W): Unknown object class 'pond' stock.p3d",
    '00:00:12.931' + physicsError,
    "00:00:12.945 ENTITY (W): Unknown object class 'pond' stock.p3d",
    "00:00:31.000 ENTITY (W): Unknown object class 'clutter' stock.p3d",
    '00:00:31.100' + mismatch,
  ].join('\n'));
  await writeFile(join(dir, file), [
    { type: 'start', pid: 1, serverStart: '2026-11-26T23:59:00+01:00',
      scriptLog: 'script_2026-11-26_23-59-00.log', rpt: 'DayZServer_x64_2026-11-26_23-59-00.RPT' },
    { type: 'sample', uptime: 43, privateMiB: 400, players: 0, live: 30, loopbackQueryMs: 4, rustClient: false },
    { type: 'sample', uptime: 63, privateMiB: 412, players: null, live: 30, hostCpu: [{ logicalId: '0', busyPercent: 80 }],
      hostNetwork: { interfaces: 2, bytesPerSecond: 24000, packetsReceivedDiscarded: 2, counterResets: 0 },
      serverProcess: { readMiBPerSecond: 1.5, writeMiBPerSecond: 0, pageFaultsPerSecond: 60 },
      rustClient: true, rustPrivateMiB: 23000, rustWorkingMiB: 8500 },
    { type: 'sample', uptime: 91, privateMiB: 424, players: 1, live: 30, localClient: true, loopbackQueryMs: 12,
      hostCpu: [{ logicalId: '0', busyPercent: 60 }, { logicalId: '1', busyPercent: 97 }],
      hostNetwork: { interfaces: 1, bytesPerSecond: 18000, packetsReceivedDiscarded: 4, packetsOutboundErrors: 1, counterResets: 1 },
      serverProcess: { readMiBPerSecond: 0, writeMiBPerSecond: 0.6 } },
    { type: 'end', reason: 'duration' },
  ].map(value => JSON.stringify(value)).join('\n'));
  const report = await reportSoak(join(dir, file), dir);
  assert.equal(report.completed, true);
  assert.deepEqual(report.logFiles, { scriptLog, rpt });
  assert.deepEqual(report.terrain.beforeFirstBridge, { clutter: 1, pond: 1 });
  assert.equal(report.terrain.clutter, 2);
  assert.equal(report.terrain.pond, 2);
  assert.equal(report.terrain.peakPerSecond, 2);
  assert.deepEqual(report.physics, { errors: 3, messageBytes: 2 * (12 + mismatch.length) + 12 + physicsError.length,
    layerMismatches: 2, beforeFirstBridge: 1, errorCountVsMaxGap: 1,
    topLayerMismatches: [{ asset: 'dz\\walls\\gate.p3d', originalLayer: 'AI', requestedLayer: 'CHARACTER', count: 2 }] });
  assert.equal(report.worstWindows[0].physicsErrors, 3);
  assert.deepEqual(report.expansionStorage, { count: 3, totalMs: 47, maxMs: 18, hitchCountVsMaxGap: 0.87 });
  assert.equal(report.worstWindows[0].expansionStorageHitches, 2);
  assert.deepEqual(report.worstWindows[0].worstGapLogEvents, {
    from: '2026-11-26T23:00:12.930Z', until: '2026-11-26T23:00:13.000Z',
    terrainWarnings: 1, physicsErrors: 1, expansionStorageHitches: 1,
  });
  assert.ok(report.worstWindows.slice(1).every(window => !window.worstGapLogEvents));
  assert.equal(report.timings[0].seconds, 45);
  assert.equal(report.timings[0].phases.nearby_query.calls, 3);
  assert.deepEqual(report.timings[0].phases.nearby_reduced_radius_query, { calls: 1, totalMs: 3, maxMs: 3, meanMs: 3 });
  assert.deepEqual(report.timings[0].phases.checkpoint, { calls: 1, totalMs: 0.5, maxMs: 0.5, meanMs: 0.5 });
  assert.deepEqual(report.timings[0].phases.expansion_ce, { calls: 3, totalMs: 12, maxMs: 7, meanMs: 4 });
  assert.deepEqual(report.timings[0].phases.snapshot_io, { calls: 1, totalMs: 0.6, maxMs: 0.6, meanMs: 0.6 });
  assert.deepEqual(report.timings[0].worstGapWork, {
    bridgeCalls: 1, bridgeMs: 4, nativeQueryMs: 3, beforeMissionMs: 61, missionParentMs: 2,
    expansionCeCalls: 2, expansionCeMs: 8,
    snapshotMs: 1, snapshotJsonMs: 0.4, snapshotIoMs: 0.6,
  });
  assert.deepEqual(report.worstWindows[0].worstGapWork, report.timings[0].worstGapWork);
  assert.equal(report.loopbackQuery.misses, 1);
  assert.equal(report.localClientObserved, true);
  assert.equal(report.memory.privateMiB.change, 24);
  assert.equal(report.io.serverProcess.readMiBPerSecond.count, 2);
  assert.equal(report.io.serverProcess.readMiBPerSecond.min, 0);
  assert.deepEqual(report.io.serverProcess.pageFaultsPerSecond, { count: 1, min: 60, max: 60, p50: 60, p95: 60 });
  assert.deepEqual(report.blocks[0].serverProcess, report.io.serverProcess);
  assert.equal(report.blocks[0].rustClientSamples, 1);
  assert.equal(report.blocks[0].rustStatusSamples, 2);
  assert.equal(report.rustClient.statusSamples, 2);
  assert.equal(report.rustClient.privateMiB.max, 23000);
  assert.equal(report.rustClient.workingMiB.max, 8500);
  assert.equal(report.hostCounters.logicalProcessors[0].busyPercent.p95, 80);
  assert.equal(report.hostCounters.logicalProcessors[1].busyPercent.max, 97);
  assert.equal(report.hostCounters.networkInterfaces.bytesPerSecond.p95, 24000);
  assert.equal(report.hostCounters.networkInterfaces.interfaceCount.min, 1);
  assert.equal(report.hostCounters.networkInterfaces.packetsReceivedDiscarded, 6);
  assert.equal(report.hostCounters.networkInterfaces.packetsOutboundErrors, 1);
  assert.equal(report.hostCounters.networkInterfaces.counterResets, 1);
  for (const name of competingLogs) await writeFile(join(dir, name), '');
  await assert.rejects(reportSoak(join(dir, file), dir), /unique DayZ script log and RPT/);
});

test('counts observed thread states and uses only adjacent CPU readings', () => {
  const thread = (id, state, cpuMs, wait = null) => ({ id, state, cpuMs, wait });
  const sample = (elapsedMs, ...threads) => ({ type: 'sample', elapsedMs, threads });
  const summary = summarizeThreads([
    { type: 'start', pid: 20, intervalMs: 100 },
    sample(0, thread(31, 'Wait', 50, 'UserRequest'), thread(32, 'Running', 150)),
    sample(180, thread(31, 'Running', 110)),
    sample(250, thread(31, 'Ready', 120), thread(32, 'Wait', 155, 'ExecutionDelay')),
    { type: 'end', reason: 'duration' },
  ]);
  assert.equal(summary.completed, true);
  assert.equal(summary.maxSamplerGapMs, 180);
  assert.equal(summary.samples, 3);
  assert.deepEqual(summary.threads, [
    { id: 31, cpuMs: 70, samples: 3, states: { 'Wait:UserRequest': 1, Running: 1, Ready: 1 } },
    { id: 32, cpuMs: 0, samples: 2, states: { Running: 1, 'Wait:ExecutionDelay': 1 } },
  ]);
});

test('keeps startup process telemetry separate from bridge heartbeat timing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sgc-startup-soak-'));
  const scriptLog = 'script_2026-11-29_12-00-00.log';
  const rpt = 'DayZServer_x64_2026-11-29_12-00-00.RPT';
  const capture = join(dir, 'soak.jsonl');
  t.after(async () => {
    await Promise.all([unlink(join(dir, scriptLog)), unlink(join(dir, rpt)), unlink(capture)]);
    await rmdir(dir);
  });
  const at = second => '2026-11-29T12:00:' + String(second).padStart(2, '0') + '+01:00';
  const start = { type: 'start', pid: 7, serverStart: at(0), scriptLog, rpt, intervalSeconds: 10 };
  const sample = (elapsed, uptime, privateMiB) => ({
    type: 'sample', at: at(elapsed), elapsed, processAgeSeconds: elapsed, uptime, privateMiB,
  });
  const writeCapture = samples => writeFile(capture, [start, ...samples, { type: 'end', reason: 'duration' }]
    .map(row => JSON.stringify(row)).join('\n'));
  await writeFile(join(dir, scriptLog), '');
  await writeFile(join(dir, rpt), '');

  await writeCapture([sample(0, null, 200), sample(10, null, 250)]);
  const early = await reportSoak(capture, dir);
  assert.equal(early.firstUptime, null);
  assert.equal(early.bridgeHeartbeatSamples, 0);
  assert.equal(early.lastProcessAgeSeconds, 10);
  assert.equal(early.memory.privateMiB.change, 50);
  assert.deepEqual(early.timings, []);

  await writeCapture([sample(0, 669, 200), sample(10, 669, 250), sample(20, 20, 300), sample(30, 30, 400)]);
  const recovered = await reportSoak(capture, dir);
  assert.equal(recovered.firstUptime, 20);
  assert.equal(recovered.lastUptime, 30);
  assert.equal(recovered.bridgeHeartbeatSamples, 2);
  assert.equal(recovered.memory.privateMiB.change, 200);
  assert.equal(recovered.memory.privateMiBPerHour, 24000);

  await writeCapture([sample(0, 0, null), sample(10, 10, 1000), sample(20, 20, 1100), sample(30, 30, null)]);
  const missingEndpoints = await reportSoak(capture, dir);
  assert.equal(missingEndpoints.memory.privateMiB.change, 100);
  assert.equal(missingEndpoints.memory.privateMiBPerHour, 36000);

  await writeCapture([sample(null, 0, null), sample(null, 10, 1000), sample(null, 20, 1100), sample(null, 30, null)]);
  assert.equal((await reportSoak(capture, dir)).memory.privateMiBPerHour, 36000);

  await writeCapture([sample(10, null, 1000), sample(10, null, 1100)]);
  assert.equal((await reportSoak(capture, dir)).memory.privateMiBPerHour, null);

  await writeCapture([sample(null, null, 1000), sample(10, null, 1050), sample(20, null, 1100)]);
  assert.equal((await reportSoak(capture, dir)).memory.privateMiBPerHour, null);

  await writeCapture([sample(null, 0, 1000), sample(10, 10, 1050), sample(20, 20, 1100)]);
  assert.equal((await reportSoak(capture, dir)).memory.privateMiBPerHour, 18000);
});

test('partitions complete frame windows only when their workload observations agree', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sgc-workload-'));
  const scriptLog = 'script_2026-11-28_12-00-00.log';
  const rpt = 'DayZServer_x64_2026-11-28_12-00-00.RPT';
  const capture = join(dir, 'soak.jsonl');
  t.after(async () => {
    await Promise.all([unlink(join(dir, scriptLog)), unlink(join(dir, rpt)), unlink(capture)]);
    await rmdir(dir);
  });

  const windows = [[5, 250], [15, 16], [35, 65], [45, 98], [75, 135],
    [105, 138], [135, 50], [165, 25], [195, 101], [210, 201]];
  await writeFile(join(dir, scriptLog), windows.map(([uptime, gap]) => {
    const clock = new Date(Date.UTC(2026, 10, 28, 12) + uptime * 1000).toISOString().slice(11, 23);
    return clock + ` SCRIPT : [SgcPerf] mode=staggered uptime=${uptime} seconds=15 frames=10`
      + ` over50=${Number(gap >= 50)} over100=${Number(gap >= 100)} max_gap_ms=${gap}`
      + ` max_timeslice_ms=33 max_bridge_calls=1 max_bridge_ms=5 gap_buckets=1:9,${gap}:1`;
  }).join('\n'));
  await writeFile(join(dir, rpt), '');

  const samples = [
    [0, 0, false, false, false],
    [10, 0, false, false, false],
    [20, 0, false, false, false],
    [30, 2, false, true, false],
    [40, 2, false, true, false],
    [50, 2, false, true, false],
    [60, 0, true, false, false],
    [70, 0, true, false, false],
    [80, 0, true, false, false],
    [110, 0, true, false, false],
    [120, 0, undefined, false, false],
    [130, 0, undefined, false, false],
    [140, 0, undefined, false, false],
    [150, 0, false, true, false],
    [160, 0, false, true, false],
    [170, 0, false, true, false],
    [180, 0, false, false, true],
    [190, 0, false, false, true],
    [200, 0, false, false, true],
  ].map(([uptime, players, rustClient, localClient, diagnostic]) =>
    ({ type: 'sample', uptime, players, rustClient, localClient, diagnostic }));
  const start = { type: 'start', pid: 1, serverStart: '2026-11-28T12:00:00+01:00', scriptLog, rpt };
  const writeCapture = intervalSeconds => writeFile(capture, [
    { ...start, intervalSeconds }, ...samples, { type: 'end', reason: 'duration' },
  ].map(row => JSON.stringify(row)).join('\n'));

  await writeCapture(10);
  const report = await reportSoak(capture, dir);
  const cohorts = Object.fromEntries(report.workloadTimings.map(({ label, count, timings: [timings] }) =>
    [label, { count, largestGap: timings.maxGapMs }]));
  assert.deepEqual(cohorts, {
    contended: { count: 2, largestGap: 135 },
    connected: { count: 1, largestGap: 98 },
    idle: { count: 1, largestGap: 16 },
    unknown: { count: 4, largestGap: 138 },
  });
  assert.equal(report.timings[0].windows, 8);
  for (const field of ['windows', 'frames', 'over50', 'over100']) {
    const total = report.workloadTimings.reduce((sum, row) => sum + row.timings[0][field], 0);
    assert.equal(total, report.timings[0][field], field);
  }

  await writeCapture(undefined);
  const legacy = await reportSoak(capture, dir);
  assert.deepEqual(legacy.workloadTimings, [{ label: 'unknown', count: 8, timings: report.timings }]);
});

test('pairs complete server windows with real-format client times and excludes partial windows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sgc-paired-frames-'));
  const scriptLog = 'script_2026-11-27_14-00-00.log';
  const rpt = 'DayZServer_x64_2026-11-27_14-00-00.RPT';
  const capture = 'soak.jsonl';
  const client = 'frames.csv';
  const qpcClient = 'frames-qpc.csv';
  t.after(async () => {
    for (const path of [scriptLog, rpt, capture, client, qpcClient, qpcClient + '.clock.json']) {
      await unlink(join(dir, path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(dir);
  });
  const windows = [
    ['14:00:15.000', 15, 53],
    ['14:00:30.000', 30, 16],
    ['14:00:45.000', 45, 125],
    ['14:01:00.000', 60, 59],
    ['14:01:15.000', 75, 63],
  ].map(([clock, uptime, gap]) => `${clock} SCRIPT : [SgcPerf] mode=staggered uptime=${uptime}`
    + ` seconds=15 frames=10 over50=${Number(gap >= 50)} over100=${Number(gap >= 100)} max_gap_ms=${gap}`
    + ' max_timeslice_ms=33 max_bridge_calls=1 max_bridge_ms=5 nearby_reuse_ms=0'
    + ` update=1,0,0 inventory=1,0,0 nearby=1,4,4 snapshot=1,0,0 bridge=1,5,5 nearby_query=1,3,3 gap_buckets=1:9,${gap}:1`);
  await writeFile(join(dir, scriptLog), windows.join('\n'));
  await writeFile(join(dir, rpt), '');
  await writeFile(join(dir, capture), [
    { type: 'start', pid: 1, serverStart: '2026-11-27T14:00:00+01:00', scriptLog, rpt },
    { type: 'sample', uptime: 0, players: 1 },
    { type: 'sample', uptime: 77, players: 1, localClient: true },
    { type: 'end', reason: 'duration' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const rows = ['Application,ProcessID,SwapChainAddress,CPUStartDateTime,DisplayedTime,CPUBusy,GPUBusy'];
  const local = Date.parse('2026-11-27T14:00:00Z');
  for (let ms = 10000; ms < 65000; ms += 16) {
    if ((ms >= 21760 && ms < 21808) || (ms >= 35600 && ms < 35696)) continue;
    const time = new Date(local + ms).toISOString().replace('T', ' ').replace('Z', '000000');
    rows.push(`DayZ_x64.exe,41,0x1,${time},16,6,11`);
  }
  await writeFile(join(dir, client), rows.join('\n'));
  const { clientComparison } = await reportSoak(join(dir, capture), dir, { clientCsv: join(dir, client), clientPid: 41 });
  assert.equal(clientComparison.completePairedWindows, 3);
  assert.equal(clientComparison.windows[0].until, '2026-11-27T13:00:30.000Z');
  assert.deepEqual(clientComparison.windowsAtLeast50Ms, { both: 1, serverOnly: 1, clientOnly: 1, neither: 0 });
  assert.deepEqual(clientComparison.windowsAtLeast100Ms, { both: 1, serverOnly: 0, clientOnly: 0, neither: 2 });
  assert.equal(clientComparison.cpuBusyMs.p95, 6);
  assert.equal(clientComparison.gpuBusyMs.p95, 11);

  const epochMs = local - 60 * 60 * 1000;
  const clock = { schemaVersion: 1, clientPid: 41, frequency: 1000,
    start: { counter: 100000, epochMs, spanMs: 1 },
    end: { counter: 170000, epochMs: epochMs + 70000, spanMs: 1 } };
  await writeFile(join(dir, qpcClient + '.clock.json'), JSON.stringify(clock));
  const qpcRows = [
    rows[0].replace('CPUStartDateTime', 'CPUStartQPC'),
    'DayZ_x64.exe,41,0x1,115000,16,6,11',
    ...rows.slice(1).map(row => {
      const fields = row.split(',');
      const ms = Date.parse(fields[3].replace(' ', 'T') + 'Z') - local;
      if (ms <= 15000) return null;
      fields[3] = 100000 + ms;
      return fields.join(',');
    }).filter(Boolean),
  ];
  await writeFile(join(dir, qpcClient), qpcRows.join('\n'));
  const qpc = await reportSoak(join(dir, capture), dir, { clientCsv: join(dir, qpcClient), clientPid: 41, clientOffset: '-09:00' });
  assert.equal(qpc.clientComparison.completePairedWindows, 2);
  assert.equal(qpc.clientComparison.windows[0].until, '2026-11-27T13:00:45.000Z');
  assert.deepEqual(qpc.clientComparison.windowsAtLeast50Ms, { both: 1, serverOnly: 1, clientOnly: 0, neither: 0 });

  const boundaryRows = qpcRows.filter((row, index) => {
    const counter = Number(row.split(',')[3]);
    return index === 0 || counter < 144900 || counter > 145005;
  });
  const afterBoundary = boundaryRows.findIndex((row, index) => index > 0 && Number(row.split(',')[3]) > 145005);
  boundaryRows.splice(afterBoundary, 0, 'DayZ_x64.exe,41,0x1,145000,16,6,11');
  await writeFile(join(dir, qpcClient), boundaryRows.join('\n'));
  const boundary = await reportSoak(join(dir, capture), dir, { clientCsv: join(dir, qpcClient), clientPid: 41 });
  assert.deepEqual(boundary.clientComparison.windows.map(window => window.client.ambiguous100), [1, 1]);
  assert.deepEqual(boundary.clientComparison.windowsAtLeast50Ms,
    { both: 1, serverOnly: 0, clientOnly: 0, neither: 0, uncertain: 1 });
  assert.deepEqual(boundary.clientComparison.windowsAtLeast100Ms,
    { both: 1, serverOnly: 0, clientOnly: 0, neither: 0, uncertain: 1 });
});
