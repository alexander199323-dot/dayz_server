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

export async function reportClientFrames(path, clientPid) {
  const groups = new Map();
  let header;
  const metrics = { displayed: 'DisplayedTime', cpu: 'MsCPUBusy', gpu: 'MsGPUBusy' };
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const fields = csvFields(line.replace(/^\uFEFF/, ''));
    if (!header) {
      header = new Map(fields.map((name, index) => [name, index]));
      for (const name of ['Application', 'ProcessID', 'SwapChainAddress', 'CPUStartDateTime', 'DisplayedTime']) {
        if (!header.has(name)) throw new Error('Expected PresentMon v2 CSV with --date_time and display timing.');
      }
      continue;
    }
    const app = fields[header.get('Application')];
    const pid = Number(fields[header.get('ProcessID')]);
    if (app?.toLowerCase() !== 'dayz_x64.exe' || (clientPid && pid !== clientPid)) continue;
    const swapChain = fields[header.get('SwapChainAddress')];
    const time = fields[header.get('CPUStartDateTime')];
    const timestamp = Date.parse(time) + Number('0.' + (time?.match(/\.\d{3}(\d+)/)?.[1] ?? '0'));
    const key = pid + ':' + swapChain;
    const group = groups.get(key) ?? { pid, swapChain, firstFrame: time, count: 0, gaps: [], displayed: [], cpu: [], gpu: [] };
    group.count++;
    group.lastFrame = time;
    if (Number.isFinite(timestamp)) {
      if (timestamp > group.previous) group.gaps.push(Number((timestamp - group.previous).toFixed(3)));
      group.previous = timestamp;
    }
    for (const [name, column] of Object.entries(metrics)) {
      const field = fields[header.get(column)];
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
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, pid] = process.argv;
  if (!path) throw new Error('Usage: node tools/sgc_client_frame_report.mjs <presentmon.csv> [dayz-client-pid]');
  console.log(JSON.stringify(await reportClientFrames(path, Number(pid))));
}
