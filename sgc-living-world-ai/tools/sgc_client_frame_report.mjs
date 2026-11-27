import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

function csvFields(line) {
  if (!line.includes('"')) return line.split(',');
  const fields = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const letter = line[index];
    if (letter === '"') {
      if (quoted && line[index + 1] === '"') {
        value += letter;
        index++;
      } else {
        quoted = !quoted;
      }
    } else if (letter === ',' && !quoted) {
      fields.push(value);
      value = '';
    } else {
      value += letter;
    }
  }
  if (quoted) throw new Error('Malformed PresentMon CSV row.');
  fields.push(value);
  return fields;
}

function frameTime(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const percentile = fraction => values[Math.ceil(values.length * fraction) - 1];
  return {
    count: values.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), p999: percentile(0.999),
    max: values.at(-1), over50: values.filter(value => value >= 50).length, over100: values.filter(value => value >= 100).length,
  };
}

function frameTimestamp(time, localOffset) {
  const parts = time?.match(/^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})\.(\d{1,9})$/);
  if (parts) {
    const [, year, month, day, hour, minute, second, fraction] = parts;
    const pad = number => number.padStart(2, '0');
    time = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${minute}:${second}.${fraction}${localOffset}`;
  }
  const subMillisecond = Number('0.' + (time?.match(/\.\d{3}(\d+)/)?.[1] ?? '0'));
  return Date.parse(time) + subMillisecond;
}

export async function reportClientFrames(path, clientPid, { includeTimeline = false, localOffset = '' } = {}) {
  if (localOffset && !/^(Z|[+-]\d{2}:\d{2})$/.test(localOffset)) throw new Error('Expected a client UTC offset like +01:00.');
  const groups = new Map();
  let header;
  let metrics;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const fields = csvFields(line.replace(/^\uFEFF/, ''));
    if (!header) {
      header = new Map(fields.map((name, index) => [name, index]));
      for (const name of ['Application', 'ProcessID', 'SwapChainAddress', 'CPUStartDateTime', 'DisplayedTime']) {
        if (!header.has(name)) throw new Error('Expected PresentMon v2 CSV with --date_time and display timing.');
      }
      metrics = {
        displayed: header.get('DisplayedTime'),
        cpu: header.get('CPUBusy') ?? header.get('MsCPUBusy'),
        gpu: header.get('GPUBusy') ?? header.get('MsGPUBusy'),
      };
      continue;
    }
    const app = fields[header.get('Application')];
    const pid = Number(fields[header.get('ProcessID')]);
    if (app?.toLowerCase() !== 'dayz_x64.exe' || (clientPid && pid !== clientPid)) continue;
    const swapChain = fields[header.get('SwapChainAddress')];
    const time = fields[header.get('CPUStartDateTime')];
    const timestamp = frameTimestamp(time, localOffset);
    const key = pid + ':' + swapChain;
    const group = groups.get(key) ?? { pid, swapChain, firstFrame: time, count: 0, gaps: [], displayed: [], cpu: [], gpu: [] };
    group.count++;
    group.lastFrame = time;
    if (Number.isFinite(timestamp) && (group.previous === undefined || timestamp > group.previous)) {
      group.firstEpochMs ??= timestamp;
      if (group.previous !== undefined) {
        const gap = Number((timestamp - group.previous).toFixed(3));
        group.gaps.push(gap);
        if (includeTimeline && gap >= 50) {
          group.slowGaps ??= [];
          group.slowGaps.push({ at: timestamp, ms: gap });
        }
      }
      group.previous = timestamp;
    }
    for (const [name, column] of Object.entries(metrics)) {
      const field = fields[column];
      if (!field?.trim()) continue;
      const value = Number(field);
      if (Number.isFinite(value) && value >= 0) group[name].push(value);
    }
    groups.set(key, group);
  }
  const game = [...groups.values()].sort((a, b) => b.displayed.length - a.displayed.length || b.count - a.count)[0];
  if (!game?.gaps.length) throw new Error('Capture at least two dated DayZ client frames on one swap chain.');
  return {
    csv: path, clientPid: game.pid, swapChain: game.swapChain, firstFrame: game.firstFrame, lastFrame: game.lastFrame,
    presents: game.count, frameStartGapMs: frameTime(game.gaps), displayedMs: frameTime(game.displayed),
    cpuBusyMs: frameTime(game.cpu), gpuBusyMs: frameTime(game.gpu),
    ...(includeTimeline && { timeline: { from: game.firstEpochMs, until: game.previous, slowGaps: game.slowGaps ?? [] } }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, pid] = process.argv;
  if (!path) throw new Error('Usage: node tools/sgc_client_frame_report.mjs <presentmon.csv> [dayz-client-pid]');
  console.log(JSON.stringify(await reportClientFrames(path, Number(pid))));
}
