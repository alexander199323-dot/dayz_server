import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

const [, , agent, scenario] = process.argv;
if (scenario === 'unavailable') {
  console.error('command not found');
  process.exitCode = 3;
} else if (scenario === 'copilot-quota') {
  if (agent === 'codex') {
    console.error('command not found');
  } else {
    console.log(JSON.stringify({ type: 'session.error', data: { message: 'You have exceeded your monthly quota' } }));
  }
  process.exitCode = 1;
} else if (scenario === 'approval-complete' || scenario === 'approval-incomplete') {
  if (scenario === 'approval-complete') await writeFile('fixture.txt', 'sgc-orchestrator-ok\n');
  console.log('Optional shell tool denied');
} else if (scenario === 'wait') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await writeFile('.git/sgc-dev-fixture-child', String(child.pid));
  await setTimeout(30000);
} else if (agent === 'codex') {
  await writeFile('fixture.txt', 'first-provider-partial\n');
  if (scenario === 'crash') {
    process.exitCode = 37;
  } else {
    console.error('usage limit reached');
    process.exitCode = 9;
  }
} else {
  assert.equal(await readFile('fixture.txt', 'utf8'), 'first-provider-partial\n');
  await writeFile('fixture.txt', 'sgc-orchestrator-ok\n');
}
