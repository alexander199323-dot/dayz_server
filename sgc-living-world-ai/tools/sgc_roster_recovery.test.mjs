import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverSkill, emptyExperientialMemory, recordExperience, skillForGoal }
  from './sgc_experiential_memory.mjs';
import { starterBoxEnclosure } from './sgc_settlements.mjs';

const tools = ['sgc_world_population', 'sgc_agent_profiles', 'sgc_agent_decisions', 'sgc_expeditions', 'sgc_experiential_memory',
  'sgc_goal_plan', 'sgc_reasoning', 'sgc_snapshots', 'sgc_resource_knowledge', 'sgc_settlements', 'sgc_trader_directory'];
const arena = ['sgc-agent-registry', 'sgc-world-roles', 'sgc-survivor-personalities'];
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function writeFixture(root, ...entries) {
  await Promise.all(entries.map(async ([relative, data]) => {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
  }));
}

async function copyPlannerFixture(checkout) {
  for (const [folder, names, extension] of [['tools', tools, 'mjs'], ['arena', arena, 'json']]) {
    await mkdir(join(checkout, folder), { recursive: true });
    await Promise.all(names.map(name => {
      const file = name + '.' + extension;
      return copyFile(new URL('../' + folder + '/' + file, import.meta.url), join(checkout, folder, file));
    }));
  }
  const site = { home: { x: 146, z: 150 }, patrol: { x: 170, z: 155 }, military: { x: 180, z: 170 } };
  await writeFixture(checkout, ['arena/sgc-hostile-squad-sites.json', Array(15).fill(site)]);
}

async function readMailbox(path) {
  try {
    return (await readJson(path)).commands[0];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

test('a malformed spawned flag cannot drive an anchor action', { timeout: 30000 }, async t => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-invalid-anchor-'));
  const bridge = join(root, 'profiles', 'IsuSurvivor');
  const checkout = join(root, 'checkout');
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  await copyPlannerFixture(checkout);
  const mission = 'mpmissions/empty.deerisle';
  const state = spawned => ({ uptime: 180,
    npc: { alive: 1, spawned, health: 100, water: 500, energy: 5000,
      name: 'Birgit', classname: 'SurvivorF_Rebecca', sgc_team: 'camp', sgc_faction: 'civilian',
      pos_x: 148, pos_y: 1, pos_z: 150 },
    command: { id: '', action: '', status: 'idle' }, inventory: [], nearby: [], world: { time: '12:00' } });
  await writeFixture(root,
    [mission + '/expansion/settings/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[148, 0, 150]] }] }],
    [mission + '/env/zombie_territories.xml', '<zone name="InfectedVillage" x="220" z="220" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="168 1 150" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>'],
    ['profiles/IsuSurvivor/state_viktor.json', { ...state(0), npc: { alive: 0, spawned: 0 } }],
    ['profiles/IsuSurvivor/state_birgit.json', state('0')]);
  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=3'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const mailbox = join(bridge, 'commands_birgit.json');
  const metrics = join(bridge, 'sgc_planner_metrics.json');
  const deadline = Date.now() + 24000;
  let ready = false;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    try { await readFile(metrics); ready = true; break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(80);
  }
  assert.ok(ready, log);
  assert.equal(await readMailbox(mailbox), null, log);
  await writeFile(join(bridge, 'state_birgit.json'), JSON.stringify(state(1)));
  const time = new Date();
  await utimes(join(bridge, 'state_viktor.json'), time, time);
  let action;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    action = await readMailbox(mailbox);
    if (action) break;
    await delay(80);
  }
  assert.ok(action, log);
});

async function recoveryClockFixture(t, { invalidActorClock = false, closeRestart = false } = {}) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-future-anchor-'));
  const bridge = join(root, 'profiles', 'IsuSurvivor');
  const checkout = join(root, 'checkout');
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  await copyPlannerFixture(checkout);
  const mission = 'mpmissions/empty.deerisle';
  const slot = 'sgcworld01';
  const previousSession = '2026-12-15-22-9-1-38-54';
  const currentSession = '2026-12-15-22-9-5-41-57';
  const state = { uptime: 180, ...(closeRestart && { sgc_session: previousSession }),
    npc: { alive: 1, spawned: 1, health: 100, water: 500, energy: 5000,
    name: 'Living fixture', classname: 'SurvivorF_Rebecca', sgc_team: 'sgc-squad-1', sgc_faction: 'raiders',
    pos_x: 148, pos_y: 1, pos_z: 150 },
    command: { id: '', action: '', status: 'idle' }, inventory: [], nearby: [], world: { time: '12:00' } };
  await writeFixture(root,
    [mission + '/expansion/settings/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[148, 0, 150]] }] }],
    [mission + '/env/zombie_territories.xml', '<zone name="InfectedVillage" x="220" z="220" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="168 1 150" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>'],
    [mission + '/storage_1/expansion/ai/SGC_' + slot + '/group.bin', 'fixture archive'],
    ['profiles/IsuSurvivor/state_viktor.json', { uptime: 180, npc: { alive: 0, spawned: 0 } }],
    ['profiles/IsuSurvivor/state_' + slot + '.json', invalidActorClock ? { ...state, uptime: 1e308 } : state]);
  const anchor = join(bridge, 'state_viktor.json');
  const future = new Date(Date.now() + 120000);
  if (closeRestart) {
    const previousWrite = new Date(Date.now() - 1500);
    await writeFile(anchor, JSON.stringify({ uptime: 180, sgc_session: previousSession, npc: { alive: 0, spawned: 0 } }));
    await utimes(anchor, previousWrite, previousWrite);
    await writeFile(join(bridge, 'state_birgit.json'),
      JSON.stringify({ uptime: 180, sgc_session: currentSession, npc: { alive: 0, spawned: 0 } }));
  } else if (!invalidActorClock) {
    await utimes(anchor, future, future);
  }
  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=4'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const mailbox = join(bridge, 'commands_' + slot + '.json');
  const heldUntil = Date.now() + 3500;
  let command;
  while (Date.now() < heldUntil) {
    assert.equal(child.exitCode, null, log);
    command = await readMailbox(mailbox);
    if (command) break;
    await delay(80);
  }
  if (closeRestart) {
    assert.equal(command?.action, 'sgc_restore_survivor', log);
    assert.equal(command.sgc_session, currentSession);
    return;
  }
  assert.equal(command, null, log);
  if (invalidActorClock) return;
  const current = new Date();
  await writeFile(join(bridge, 'state_birgit.json'), JSON.stringify({ uptime: 180, npc: { alive: 0, spawned: 0 } }));
  await utimes(join(bridge, 'state_' + slot + '.json'), current, current);
  const deadline = Date.now() + 13000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    command = await readMailbox(mailbox);
    if (command) break;
    await delay(80);
  }
  assert.ok(command, log);
  assert.notEqual(command.action, 'sgc_restore_survivor', log);
}

test('a future-dated anchor cannot trigger survivor restoration', { timeout: 25000 },
  t => recoveryClockFixture(t));

test('an impossible survivor uptime cannot trigger restoration', { timeout: 25000 },
  t => recoveryClockFixture(t, { invalidActorClock: true }));

test('a closely restarted bridge receives its own session on a saved survivor restore', { timeout: 25000 },
  t => recoveryClockFixture(t, { closeRestart: true }));

async function unsupportedLearningFixture(t, future, { unrecognized = true, outerExtension, verifyReceipt } = {}) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-future-learning-'));
  const bridge = join(root, 'profiles', 'IsuSurvivor');
  const checkout = join(root, 'checkout');
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  await copyPlannerFixture(checkout);
  const mission = 'mpmissions/empty.deerisle';
  const slot = 'sgcworld01';
  const state = { uptime: 180, npc: { alive: 1, spawned: 1, health: 100, water: 5000, energy: 1000,
    name: 'Living fixture', classname: 'SurvivorF_Rebecca', sgc_team: 'sgc-squad-1', sgc_faction: 'raiders',
    pos_x: 148, pos_y: 1, pos_z: 150 },
    command: { id: '', action: '', status: 'idle' },
    inventory: [{ classname: 'Apple', health: 100, quantity: 1, food_safe: true }],
    nearby: [], world: { time: '12:00' } };
  await writeFixture(root,
    [mission + '/expansion/settings/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[148, 0, 150]] }] }],
    [mission + '/env/zombie_territories.xml', '<zone name="InfectedVillage" x="220" z="220" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="168 1 150" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>'],
    ['profiles/IsuSurvivor/state_viktor.json', { uptime: 180, npc: { alive: 0, spawned: 0 } }],
    ['profiles/IsuSurvivor/state_' + slot + '.json', state],
    ['profiles/IsuSurvivor/sgc_world_memory_' + slot + '.json', {
      experientialMemory: future, ...(outerExtension && { extension: outerExtension }),
    }]);
  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=4'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const deadline = Date.now() + 18000;
  let command;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    command = await readMailbox(join(bridge, 'commands_' + slot + '.json'));
    if (command) break;
    await delay(80);
  }
  assert.ok(command, log);
  assert.equal(command.action, 'eat', log);
  const memoryPath = join(bridge, 'sgc_world_memory_' + slot + '.json');
  let saved = await readJson(memoryPath);
  assert.deepEqual(saved.experientialMemory, future);
  if (outerExtension) assert.deepEqual(saved.extension, outerExtension);
  if (unrecognized) assert.match(log, /"event":"experiential_memory_unrecognized"/);
  else assert.doesNotMatch(log, /"event":"experiential_memory_unrecognized"/);
  if (!verifyReceipt) return;

  await unlink(join(bridge, 'commands_' + slot + '.json'));
  const anchor = join(bridge, 'state_viktor.json');
  const slotState = join(bridge, 'state_' + slot + '.json');
  const fed = { ...state, npc: { ...state.npc, energy: 3000 }, inventory: [],
    command: { id: command.id, action: 'eat', status: 'done' } };
  await writeFile(slotState, JSON.stringify(fed));
  const receiptDeadline = Date.now() + 27000;
  while (Date.now() < receiptDeadline) {
    assert.equal(child.exitCode, null, log);
    const now = new Date();
    await utimes(anchor, now, now);
    await utimes(slotState, now, now);
    saved = await readJson(memoryPath);
    if (saved.recent?.some(event => event.id === command.id)) break;
    await delay(500);
  }
  assert.ok(saved.recent?.some(event => event.id === command.id), log);
  assert.deepEqual(saved.experientialMemory, future);
}

test('planner actions preserve unsupported experiential memory', { timeout: 25000 }, t =>
  unsupportedLearningFixture(t, { version: 99, episodes: [{ receiptId: 'future-receipt' }], futureField: { kept: true } }));

test('planner actions preserve malformed experiential memory', { timeout: 25000 }, t =>
  unsupportedLearningFixture(t, { version: 1, episodes: 'bad', facts: null, skills: [] }));

test('planner actions preserve malformed experiential collection types', { timeout: 25000 }, t =>
  unsupportedLearningFixture(t, { ...emptyExperientialMemory(), facts: ['unrecognized facts'] }));

test('planner actions preserve malformed experiential fact records through a survival receipt', { timeout: 40000 }, t =>
  unsupportedLearningFixture(t, { ...emptyExperientialMemory(), facts: { resource: [{ key: 'preserve-incomplete-fact' }] } },
    { verifyReceipt: true }));

test('planner actions preserve malformed skill-transfer records', { timeout: 25000 }, t =>
  unsupportedLearningFixture(t, { ...emptyExperientialMemory(), transfers: [{ receiptId: 'incomplete-transfer' }] }));

test('planner actions preserve compatible experiential memory extensions', { timeout: 25000 }, t =>
  unsupportedLearningFixture(t, { ...emptyExperientialMemory(), extension: { kept: true } }, { unrecognized: false }));

test('planner actions preserve unrelated strategic memory fields', { timeout: 25000 }, t =>
  unsupportedLearningFixture(t, emptyExperientialMemory(), { unrecognized: false, outerExtension: { kept: true } }));

test('the planner resumes a recently blocked patrol with a shorter local leg', { timeout: 20000 }, async t => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-patrol-recovery-'));
  const checkout = join(root, 'checkout');
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  await copyPlannerFixture(checkout);
  const mission = 'mpmissions/empty.deerisle';
  const slot = 'sgcworld01';
  const bridge = 'profiles/IsuSurvivor/';
  const origin = { x: 150, z: 150 };
  const profile = (await readJson(join(checkout, 'arena', 'sgc-survivor-personalities.json')))[slot];
  const range = 55 + profile.skills.exploration * 8 + profile.riskTolerance * 3;
  const until = Date.now() + 120000;
  await writeFixture(root,
    [mission + '/expansion/settings/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[150, 0, 150]] }] }],
    [mission + '/env/zombie_territories.xml',
      '<zone name="InfectedVillage" x="400" z="150" /><zone name="InfectedVillage" x="150" z="450" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="600 1 600" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>'],
    [bridge + 'state_viktor.json', { uptime: 180, npc: { alive: 0, spawned: 0 } }],
    [bridge + 'state_' + slot + '.json', { uptime: 180,
      npc: { alive: 1, spawned: 1, health: 100, water: 5000, energy: 5000, name: 'Fixture',
        sgc_team: 'sgc-squad-1', sgc_faction: 'raiders', pos_x: origin.x, pos_y: 1, pos_z: origin.z },
      command: { id: '', action: '', status: 'idle' }, inventory: [], nearby: [], world: { time: '12:00' } }],
    [bridge + 'sgc_world_memory_' + slot + '.json', { waypointAvoidance: [
      { kind: 'clearance', x: origin.x + range, z: origin.z, origin, until },
      { kind: 'clearance', x: origin.x, z: origin.z + range, origin, until },
    ] }]);
  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=4'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const deadline = Date.now() + 7500;
  let command;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    command = await readMailbox(join(root, bridge, 'commands_' + slot + '.json'));
    if (command) break;
    await delay(80);
  }
  assert.equal(command?.action, 'move_to', log);
  assert.ok(Math.abs(command.x - origin.x - range * 0.6) < 0.01, JSON.stringify(command));
  assert.equal(command.z, origin.z);
});

test('the planner resumes a cold settlement project and keeps unverified construction fenced off', { timeout: 25000 }, async t => {
  // The actual planner derives its server root from its copied tool path. Every mailbox stays in this fixture.
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-roster-recovery-'));
  const bridge = join(root, 'profiles', 'IsuSurvivor');
  const checkout = join(root, 'checkout');
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });

  await copyPlannerFixture(checkout);
  const registryPath = join(checkout, 'arena', 'sgc-agent-registry.json');
  const registry = await readJson(registryPath);
  registry.profiles.sgcworld01.traits.loyalty = 85;
  await writeFile(registryPath, JSON.stringify(registry));

  const mission = 'mpmissions/empty.deerisle';
  const settings = mission + '/expansion/settings';
  const clanBill = ['BSBB_HQ_T1', 'BSBB_FOUND4_FR', 'BSBB_FOUND4_T1']
    .map(ClassName => ({ ClassName, Materials: [{ ClassName: 'Nail', Amount: 1 }] }));
  await writeFixture(root,
    [settings + '/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[148, 0, 150]] }] }],
    [mission + '/env/zombie_territories.xml', '<zone name="InfectedVillage" x="220" z="220" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="168 1 150" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>'],
    ['profiles/BS_BaseBuilding/bs_config.json', { CostOverrides: clanBill, FreeBuild: { Enabled: false },
      Placement: { WorldCollision: true }, Pieces: { MaterialsRadius: 3 } }],
    ['profiles/BS_BaseBuilding/bs_territory.json', { Territory: { System: 1 }, BSTerritory: { AllowBuildOutsideTerritory: true } }]);

  const now = Date.now();
  const sites = [{ x: 150, z: 150 }, { x: 155, z: 150 }];
  const slots = ['sgcworld01', 'sgcworld02'];
  const teams = ['sgc-squad-47', 'sgc-squad-2'];
  const receipts = ['confirmed-frame', 'uncertain-frame'];
  const recent = { id: receipts[0], goal: 'place_clan_foundation', status: 'done', detail: 'Previously verified placement.', at: now - 50000 };
  const reservations = slots.map((slot, index) => ({
    slot, resource: 'MetalPlate', quantity: 1, expiresAt: now + 600000, commandId: 'supply-' + index,
  }));
  const headquarters = slots.map((slot, index) => ({ kind: 'headquarters', x: 146, z: 150, id: 'hq-' + index, slot }));
  const pending = slots.map((slot, index) => ({
    id: receipts[index], slot, goal: 'place_clan_foundation', at: now - 50000,
    step: { kind: 'frame', ...sites[index] },
  }));
  const committed = slots.map((slot, index) => [headquarters[index], ...(index === 0 ? [
    { ...pending[index].step, id: receipts[index], slot },
    ...[1, 2, 3].map(offset => ({ kind: 'frame', x: 150 + offset * 4, z: 150, id: 'older-frame-' + offset, slot })),
  ] : [])]);
  const snapshots = slots.map((slot, index) => ({
    uptime: 180,
    npc: { alive: 1, spawned: 1, health: 84, water: 2750, energy: 3250, name: index === 0 ? 'Saved roster identity' : 'Saved second identity',
      sgc_team: teams[index], sgc_faction: index === 0 ? 'civilian' : 'raiders',
      pos_x: sites[index].x - 2.2, pos_y: 1, pos_z: sites[index].z },
    command: { id: receipts[index], status: 'done', action: 'sgc_place_bs_foundation', detail: 'Prior process reported placement.' },
    inventory: ['BSBB_Blueprint', 'Hammer', 'Nail'].map(classname => ({ classname, health: 70, quantity: 1 })),
    nearby: [], world: { time: '12:00' },
  }));

  for (const [index, slot] of slots.entries()) {
    const goalPlan = {
      projectId: teams[index] + ':settlement', objective: 'establish_settlement', stage: index === 0 ? 'floors' : 'frames',
      status: 'suspended', startedAt: now - 120000, failures: 0, missing: [],
      history: [{ status: 'suspended', reason: 'Saved before restart.', at: now - 45000 }],
    };
    await writeFixture(root,
      [mission + '/storage_1/expansion/ai/SGC_' + slot + '/group.bin', 'fixture archive'],
      ['profiles/IsuSurvivor/state_' + slot + '.json', snapshots[index]],
      ['profiles/IsuSurvivor/sgc_world_memory_' + slot + '.json', { goalPlan, recent: index === 0 ? [recent] : [],
        pendingAction: { id: receipts[index], goal: pending[index].goal, site: pending[index].step } }],
      ['profiles/IsuSurvivor/sgc_reservations_' + teams[index] + '.json', { version: 1, reservations: [reservations[index]] }],
      ['profiles/IsuSurvivor/sgc_construction_' + teams[index] + '.json', { version: 1, members: [slot],
        completed: committed[index], pendingPlacement: pending[index] }]);
    const priorWritten = new Date(now - 45000);
    await utimes(join(bridge, 'state_' + slot + '.json'), priorWritten, priorWritten);
  }
  await writeFixture(root, ['profiles/IsuSurvivor/state_viktor.json', {
    uptime: 1, npc: { alive: 0, spawned: 0 }, command: { id: '', status: 'idle' },
  }]);

  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=5'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const observed = slots.map(() => []);
  const deadline = Date.now() + 16000;
  while (observed.some(commands => commands.length < 2) && Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    for (const [index, slot] of slots.entries()) {
      if (observed[index].length >= 2) continue;
      const mailbox = join(bridge, 'commands_' + slot + '.json');
      const command = await readMailbox(mailbox);
      if (!command) continue;
      observed[index].push(command);
      if (observed[index].length > 1) continue;
      assert.equal(command.action, 'sgc_restore_survivor', log);
      assert.equal(command.target, teams[index]);
      assert.equal(command.text, snapshots[index].npc.name);
      assert.equal(command.faction, snapshots[index].npc.sgc_faction);
      const state = { ...snapshots[index], uptime: (Date.now() - now) / 1000 + 1,
        command: { id: command.id, action: command.action, status: 'done' } };
      const snapshot = join(bridge, 'state_' + slot + '.json');
      await writeFile(snapshot + '.tmp', JSON.stringify(state));
      await rename(snapshot + '.tmp', snapshot);
      await unlink(mailbox);
    }
    if (observed.every(commands => commands.length >= 2)) break;
    await delay(80);
  }

  assert.deepEqual(observed.map(commands => commands.map(command => command.action)),
    [['sgc_restore_survivor', 'sgc_finish_bs_floor'], ['sgc_restore_survivor', 'move_to']], log);
  for (const [index, slot] of slots.entries()) {
    const memory = await readJson(join(bridge, 'sgc_world_memory_' + slot + '.json'));
    assert.equal(memory.goalPlan.projectId, teams[index] + ':settlement');
    assert.equal(memory.goalPlan.startedAt, now - 120000);
    assert.equal(memory.goalPlan.status, 'active');
    assert.deepEqual(memory.recent, index === 0 ? [recent] : []);
    const ledger = await readJson(join(bridge, 'sgc_construction_' + teams[index] + '.json'));
    if (index === 0) {
      assert.deepEqual(ledger.completed, committed[index]);
      assert.equal(ledger.pendingPlacement.id, observed[index][1].id);
      assert.equal(ledger.pendingPlacement.step.kind, 'floor');
    } else {
      assert.deepEqual(ledger.completed, committed[index]);
      assert.equal(ledger.pendingPlacement.id, receipts[1]);
      assert.equal(ledger.pendingPlacement.verification, 'required');
      assert.deepEqual(ledger.pendingPlacement.priorReceipt, snapshots[index].command);
    }
    const claims = await readJson(join(bridge, 'sgc_reservations_' + teams[index] + '.json'));
    assert.deepEqual(claims.reservations, [reservations[index]]);
  }
});

async function runWallSupplyFixture(t, stockDressing, bleeding = false, replayRouteReceipt = false, craftDressing = false,
  learnedCompetingSkill = false, receiptMismatch = false, hunger = false, exteriorRetry = false) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-wall-supply-'));
  const bridge = join(root, 'profiles', 'IsuSurvivor');
  const checkout = join(root, 'checkout');
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });

  await copyPlannerFixture(checkout);

  const mission = 'mpmissions/empty.deerisle';
  const settings = mission + '/expansion/settings';
  const costs = [
    { ClassName: 'BSBB_HQ_T1', Materials: [{ ClassName: 'Nail', Amount: 1 }] },
    { ClassName: 'BSBB_FOUND4_FR', Materials: [{ ClassName: 'Nail', Amount: 1 }] },
    { ClassName: 'BSBB_FOUND4_T1', Materials: [{ ClassName: 'Nail', Amount: 1 }] },
    { ClassName: 'BSBB_WALL4_FR', Materials: [{ ClassName: 'WoodenPlank', Amount: 4 }, { ClassName: 'Nail', Amount: 6 }] },
  ];
  await writeFixture(root,
    [settings + '/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[148, 1, 150]] }] }],
    [mission + '/env/zombie_territories.xml', '<zone name="InfectedVillage" x="220" z="220" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="168 1 150" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>'],
    ['profiles/BS_BaseBuilding/bs_config.json', { CostOverrides: costs, FreeBuild: { Enabled: true },
      Placement: { WorldCollision: true }, Pieces: { MaterialsRadius: 3 } }],
    ['profiles/BS_BaseBuilding/bs_territory.json', { Territory: { System: 1 }, BSTerritory: { AllowBuildOutsideTerritory: true } }]);

  const now = Date.now();
  const team = 'sgc-squad-1';
  const slot = 'sgcworld01';
  const identityKey = JSON.stringify([slot, 'Planner supply fixture', 'SurvivorF_Rebecca']);
  const workflowKey = `plan:${team}:settlement:wallFrames`;
  let experientialMemory = emptyExperientialMemory();
  if (learnedCompetingSkill) {
    for (let sequence = 0; sequence < 2; sequence++) {
      const at = now - 1000 + sequence * 10;
      experientialMemory = recordExperience(experientialMemory, {
        receiptId: 'skill-search-' + sequence, domain: 'resource', key: 'search_building', action: 'move_to',
        outcome: 'done', context: { slot, identityKey, workflowKey },
      }, at);
      experientialMemory = recordExperience(experientialMemory, {
        receiptId: 'skill-weapon-' + sequence, domain: 'resource', key: 'gather_weapon', action: 'pickup',
        outcome: 'done', context: { slot, identityKey, workflowKey },
      }, at + 1);
      experientialMemory = discoverSkill(experientialMemory, 'skill-weapon-' + sequence, at + 1);
    }
    experientialMemory = recordExperience(experientialMemory, {
      receiptId: 'skill-reuse-setup', domain: 'resource', key: 'search_building', action: 'move_to',
      outcome: 'done', context: { slot, identityKey, workflowKey },
    }, now);
    assert.ok(skillForGoal(experientialMemory, 'resource', 'gather_weapon', {
      slot, identityKey, workflowKey, now,
    }));
  }
  const priorAction = { id: 'fixture-prior-supply', goal: 'seek_base_material',
    routeOrigin: { x: 120, z: 150 }, site: { action: 'move_to', x: 148, z: 150 } };
  const replayRoutes = replayRouteReceipt ? [{
    key: '8:9:37:38', at: now - 1000, lastReceipt: 'fixture-latest-route-receipt',
    wins: 2, losses: 1, lastOutcome: 'arrived', observedTeam: team,
    receiptIds: [priorAction.id, 'fixture-intervening-route-receipt', 'fixture-latest-route-receipt'],
  }] : undefined;
  const shirt = { classname: 'TShirt_Blue', health: 100, rag_source: true };
  const knife = { classname: 'KitchenKnife', health: 100 };
  const snapshot = {
    uptime: 180,
    npc: { alive: 1, spawned: 1, health: 100, water: 5000, energy: hunger ? 1000 : 5000, ...(bleeding && { bleeding: true }),
      name: 'Planner supply fixture', ...(learnedCompetingSkill && { classname: 'SurvivorF_Rebecca' }),
      sgc_team: team, sgc_faction: 'raiders', pos_x: exteriorRetry ? 150 : 147.8, pos_y: 1, pos_z: 150 },
    command: { id: priorAction.id, status: 'done', action: receiptMismatch ? 'pickup' : 'move_to', detail: 'Expedition approach — fixture' },
    inventory: [
      { classname: 'BSBB_Blueprint', health: 100, quantity: 1 },
      { classname: 'Hammer', health: 100, quantity: 1 },
      { classname: 'WoodenPlank', health: 100, quantity: 1, in_hands: 1 },
      { classname: 'Nail', health: 100, quantity: 1 },
      ...(craftDressing ? [shirt, knife] : []),
      ...(hunger ? [{ classname: 'Apple', health: 100, quantity: 1, food_safe: true }] : []),
    ],
    nearby: stockDressing && !craftDressing ? [{ kind: 'item', classname: 'BandageDressing', distance: 4, y: 1 }] : [],
    world: { time: '12:00' },
  };
  const completed = [];
  const nodes = [];
  for (let index = 0; index < 4; index += 1) {
    const x = 150 + (exteriorRetry ? index % 2 : index) * 4;
    const z = 150 + (exteriorRetry ? Math.floor(index / 2) * 4 : 0);
    const floor = { kind: 'floor', x, z, id: 'floor-' + index, slot };
    if (exteriorRetry) floor.nativePose = { classname: 'BSBB_FOUND4_T1', x, y: 1, z };
    completed.push({ kind: 'frame', x, z, id: 'frame-' + index, slot }, floor);
    nodes.push({ id: 'tile-' + (index + 1), state: 'completed', floorReceipt: floor.id, site: { x, z } });
  }
  const layout = { version: 1, template: 'bs-found4-2x2', nodes };
  if (exteriorRetry) layout.enclosure = starterBoxEnclosure(layout);
  await writeFixture(root,
    ['profiles/IsuSurvivor/state_' + slot + '.json', snapshot],
    ['profiles/IsuSurvivor/state_viktor.json', { uptime: 180, sgc_native_anchor_restore: 1, npc: { alive: 1, spawned: 1 } }],
    ['profiles/IsuSurvivor/state_birgit.json', { uptime: 180, npc: { alive: 1, spawned: 1 } }],
    ['profiles/IsuSurvivor/sgc_world_memory_' + slot + '.json', { goalPlan: {
      projectId: team + ':settlement', objective: 'establish_settlement', stage: 'wallFrames',
      status: 'active', startedAt: now - 120000, failures: 0, missing: [],
      history: [{ status: 'active', reason: 'Fixture stage active.', at: now - 120000 }],
    }, recent: [], pendingAction: priorAction, expeditionRoutes: replayRoutes, experientialMemory }],
    ['profiles/IsuSurvivor/sgc_construction_' + team + '.json', { version: 1, members: [slot], freeBuild: true, completed, ...(exteriorRetry && { layout }) }],
    ['profiles/IsuSurvivor/sgc_reservations_' + team + '.json', { version: 1, reservations: [] }],
    [mission + '/storage_1/expansion/ai/SGC_birgit/group.bin', 'fixture archive']);

  const companionState = join(bridge, 'state_birgit.json');
  const companionMailbox = join(bridge, 'commands_birgit.json');
  const priorBoot = new Date(now - 75000);
  await utimes(companionState, priorBoot, priorBoot);

  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=4', '--learn-expedition-routes'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  let companionRestore;
  if (receiptMismatch && !bleeding && !hunger) {
    const mismatchDeadline = Date.now() + 12000;
    while (!log.includes('"event":"receipt_action_mismatch"') && Date.now() < mismatchDeadline) {
      assert.equal(child.exitCode, null, log);
      const restore = await readMailbox(companionMailbox);
      if (restore) {
        assert.equal(companionRestore, undefined);
        assert.equal(restore.action, 'sgc_restore_survivor');
        companionRestore = restore.id;
        await writeFile(companionState, JSON.stringify({ uptime: 180, npc: { alive: 1, spawned: 1 },
          command: { ...restore, status: 'done' } }));
        await unlink(companionMailbox);
      }
      const currentTime = new Date();
      await utimes(join(bridge, 'state_' + slot + '.json'), currentTime, currentTime);
      await delay(80);
    }
    assert.match(log, /"event":"receipt_action_mismatch"/);
    assert.equal(await readMailbox(join(bridge, 'commands_' + slot + '.json')), null);
    const memory = await readJson(join(bridge, 'sgc_world_memory_' + slot + '.json'));
    assert.equal(memory.pendingAction.id, priorAction.id);
    assert.deepEqual(memory.experientialMemory.episodes, []);
    snapshot.command.action = 'move_to';
    await writeFile(join(bridge, 'state_' + slot + '.json'), JSON.stringify(snapshot));
  }
  const deadline = Date.now() + (bleeding ? 45000 : 18000);
  let command;
  while (!command && Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    if (receiptMismatch) {
      const currentTime = new Date();
      for (const liveSlot of [slot, 'viktor', 'birgit']) {
        await utimes(join(bridge, 'state_' + liveSlot + '.json'), currentTime, currentTime);
      }
    }
    const restore = await readMailbox(companionMailbox);
    if (restore) {
      assert.equal(companionRestore, undefined);
      assert.equal(restore.action, 'sgc_restore_survivor');
      assert.equal(restore.x, 0);
      assert.equal(restore.z, 0);
      companionRestore = restore.id;
      await writeFile(companionState, JSON.stringify({ uptime: 180, npc: { alive: 1, spawned: 1 },
        command: { ...restore, status: 'done' } }));
      await unlink(companionMailbox);
    }
    command = await readMailbox(join(bridge, 'commands_' + slot + '.json'));
    if (!command) await delay(80);
  }

  assert.ok(command, log || 'Planner did not issue a wall-supply action.');
  if (exteriorRetry) {
    assert.equal(command.action, 'move_to', log);
    assert.equal(command.text, 'sgc_floor_supply_approach', log);
    const statePath = join(bridge, 'state_' + slot + '.json');
    const mailbox = join(bridge, 'commands_' + slot + '.json');
    await unlink(mailbox);
    await writeFile(statePath, JSON.stringify({ ...snapshot,
      command: { ...command, status: 'failed', detail: 'No dry, clear ground near the planned waypoint' },
    }));
    let retry;
    const retryDeadline = Date.now() + 15000;
    while (!retry && Date.now() < retryDeadline) {
      assert.equal(child.exitCode, null, log);
      const heartbeat = new Date();
      await utimes(statePath, heartbeat, heartbeat);
      await utimes(join(bridge, 'state_viktor.json'), heartbeat, heartbeat);
      retry = await readMailbox(mailbox);
      if (!retry) await delay(80);
    }
    assert.ok(retry, log || 'Planner did not select a second landing.');
    assert.equal(retry.action, 'move_to', log);
    assert.equal(retry.text, 'sgc_floor_supply_approach', log);
    assert.ok(Math.hypot(retry.x - command.x, retry.z - command.z) > 0.5, log);
    const memory = await readJson(join(bridge, 'sgc_world_memory_' + slot + '.json'));
    assert.equal(memory.goalPlan.stage, 'wallFrames');
    assert.equal(memory.goalPlan.failures, 0);
    return;
  }

  if (receiptMismatch && (bleeding || hunger)) {
    assert.equal(command.action, bleeding ? 'pickup' : 'eat', log);
    if (bleeding) assert.equal(command.text, 'BandageDressing', log);
    assert.match(log, /"event":"receipt_action_mismatch"/);
    const memory = await readJson(join(bridge, 'sgc_world_memory_' + slot + '.json'));
    assert.deepEqual(memory.experientialMemory.episodes, []);
    return;
  }
  if (!stockDressing) {
    const savedMemory = await readJson(join(bridge, 'sgc_world_memory_' + slot + '.json'));
    assert.equal(savedMemory.experientialMemory.episodes.length, 1);
    assert.deepEqual(savedMemory.experientialMemory.skills, []);
    if (receiptMismatch) {
      assert.equal(command.action, 'sgc_stage_bs_wall_supply', log);
      assert.equal(savedMemory.recent.at(-1).id, priorAction.id);
      assert.equal(savedMemory.pendingAction, null);
      return;
    }
  }
  if (stockDressing) {
    assert.equal(command.action, craftDressing ? 'sgc_cut_spare_rags' : 'pickup', log);
    assert.equal(command.text, craftDressing ? shirt.classname : 'BandageDressing', log);
    const memoryPath = join(bridge, 'sgc_world_memory_' + slot + '.json');
    const memory = await readJson(memoryPath);
    assert.equal(memory.goalPlan.status, bleeding ? 'suspended' : 'active');
    assert.equal(memory.goalPlan.stage, 'wallFrames');
    if (bleeding) {
      const commandPath = join(bridge, 'commands_' + slot + '.json');
      const statePath = join(bridge, 'state_' + slot + '.json');
      const anchorPath = join(bridge, 'state_viktor.json');
      const dressingClass = craftDressing ? 'Rag' : 'BandageDressing';
      const ownedAfterRecipe = craftDressing
        ? snapshot.inventory.filter(item => item !== shirt).map(item => item === knife ? { ...knife, health: 95 } : item)
        : snapshot.inventory;
      if (craftDressing) {
        assert.equal(command.target, knife.classname, log);
        const recipeReceipt = { ...command, status: 'done', detail: 'Fixture garment consumed and tool worn.' };
        await unlink(commandPath);
        await writeFixture(root, ['profiles/IsuSurvivor/state_' + slot + '.json', {
          ...snapshot,
          inventory: ownedAfterRecipe,
          nearby: [{ kind: 'item', classname: dressingClass, distance: 1, y: 1 }],
          command: recipeReceipt,
        }]);
        command = null;
        const pickupDeadline = Date.now() + 12000;
        while (!command && Date.now() < pickupDeadline) {
          assert.equal(child.exitCode, null, log);
          const heartbeat = new Date();
          await utimes(statePath, heartbeat, heartbeat);
          await utimes(anchorPath, heartbeat, heartbeat);
          await delay(100);
          command = await readMailbox(commandPath);
        }
        assert.equal(command?.action, 'pickup', log);
        assert.equal(command?.text, dressingClass, log);
      }
      await unlink(commandPath);
      const pickedUp = {
        ...snapshot,
        inventory: [...ownedAfterRecipe, { classname: dressingClass, health: 100, quantity: 1 }],
        nearby: [],
        command: { ...command, status: 'done', detail: 'Fixture pickup verified.' },
      };
      await writeFixture(root, ['profiles/IsuSurvivor/state_' + slot + '.json', pickedUp]);

      const bleedingDeadline = Date.now() + 6500;
      while (Date.now() < bleedingDeadline) {
        assert.equal(child.exitCode, null, log);
        assert.equal(await readMailbox(commandPath), null, 'Planner dispatched an action while bleeding.');
        const heartbeat = new Date();
        await utimes(statePath, heartbeat, heartbeat);
        await utimes(anchorPath, heartbeat, heartbeat);
        await delay(100);
      }
      const suspended = await readJson(memoryPath);
      assert.equal(suspended.goalPlan.status, 'suspended');
      assert.equal(suspended.goalPlan.projectId, team + ':settlement');
      assert.equal(suspended.pendingAction, null);

      const treated = {
        ...pickedUp,
        npc: { ...pickedUp.npc, bleeding: false },
        inventory: ownedAfterRecipe,
        command: { ...command, status: 'done', detail: 'Fixture treatment cleared bleeding.' },
      };
      await writeFixture(root, ['profiles/IsuSurvivor/state_' + slot + '.json', treated]);

      let resumedCommand;
      while (!resumedCommand && Date.now() < deadline) {
        assert.equal(child.exitCode, null, log);
        resumedCommand = await readMailbox(commandPath);
        if (!resumedCommand) {
          const heartbeat = new Date();
          await utimes(statePath, heartbeat, heartbeat);
          await utimes(anchorPath, heartbeat, heartbeat);
          await delay(100);
        }
      }
      if (!resumedCommand) {
        const finalState = await readJson(statePath);
        const finalMemory = await readJson(memoryPath);
        assert.fail(JSON.stringify({ npc: finalState.npc, command: finalState.command,
          goalPlan: finalMemory.goalPlan, pendingAction: finalMemory.pendingAction, log }));
      }
      assert.equal(resumedCommand.action, 'sgc_stage_bs_wall_supply', log);
      assert.equal(resumedCommand.target, 'BSBB_WALL4_FR', log);
      assert.equal(resumedCommand.text, 'WoodenPlank', log);
      const resumed = await readJson(memoryPath);
      assert.equal(resumed.goalPlan.status, 'active');
      assert.equal(resumed.goalPlan.projectId, team + ':settlement');
      assert.equal(resumed.goalPlan.stage, 'wallFrames');
      return;
    }
    return;
  }
  assert.equal(command.action, 'sgc_stage_bs_wall_supply', log);
  assert.equal(command.target, 'BSBB_WALL4_FR', log);
  assert.equal(command.text, 'WoodenPlank', log);
  assert.ok(companionRestore, 'Companion was not restored through the production mailbox.');

  const metricsPath = join(bridge, 'sgc_planner_metrics.json');
  let workload;
  while (!workload && Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    try {
      const metrics = await readJson(metricsPath);
      ({ workload } = metrics);
      assert.deepEqual(metrics.anchorRecovery, { viktor: 'admitted', birgit: 'admitted', hanna: 'archive_missing' });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!workload) await delay(80);
  }
  assert.ok(workload, log || 'Planner did not publish workload metrics.');
  assert.equal(await readMailbox(join(bridge, 'commands_hanna.json')), null);
  const { snapshots, strategicMemory, receiptToDispatch } = workload;
  assert.equal(workload.pid, child.pid);
  assert.ok(workload.elapsedMs > 0);
  assert.ok(snapshots.decoded > 0 && snapshots.readAttempts >= snapshots.decoded);
  assert.equal(snapshots.calls, snapshots.decoded + snapshots.missing + snapshots.unreadable);
  assert.ok(snapshots.wallMs > 0);
  assert.equal(strategicMemory.reads, 3);
  assert.ok(strategicMemory.readWallMs > 0);
  assert.equal(strategicMemory.replacements, 2);
  const memory = await readFile(join(bridge, 'sgc_world_memory_' + slot + '.json'));
  assert.ok(strategicMemory.replacementBytes > memory.length);
  const savedMemory = JSON.parse(memory);
  assert.equal(savedMemory.recent.at(-1).id, priorAction.id);
  assert.equal(savedMemory.pendingAction, null);
  if (replayRouteReceipt) {
    assert.notEqual(priorAction.id, replayRoutes[0].lastReceipt);
    assert.deepEqual(savedMemory.expeditionRoutes, replayRoutes);
  } else {
    assert.deepEqual(savedMemory.expeditionRoutes.map(({ lastReceipt, wins, losses, lastOutcome, observedTeam, receiptIds }) =>
      ({ lastReceipt, wins, losses, lastOutcome, observedTeam, receiptIds })),
      [{ lastReceipt: priorAction.id, wins: 1, losses: 0, lastOutcome: 'arrived', observedTeam: team,
        receiptIds: [priorAction.id] }]);
  }
  assert.equal(receiptToDispatch.count, 1);
  assert.equal(receiptToDispatch.pending, 0);
  assert.equal(receiptToDispatch.dropped, 0);
  assert.ok(receiptToDispatch.totalMs > 0);
  assert.equal(receiptToDispatch.totalMs, receiptToDispatch.maxMs);
  assert.equal(receiptToDispatch.buckets.reduce((sum, count) => sum + count, 0), 1);
}

test('the planner stages wall-frame materials at an owned floor before native construction', { timeout: 25000 },
  t => runWallSupplyFixture(t, false));
test('the planner preserves construction work after a refused exterior landing', { timeout: 48000 },
  t => runWallSupplyFixture(t, false, false, false, false, false, false, false, true));
test('the planner holds a mismatched receipt until the dispatched action is observed', { timeout: 35000 },
  t => runWallSupplyFixture(t, false, false, false, false, false, true));
test('a mismatched receipt cannot prevent urgent bleeding treatment', { timeout: 55000 },
  t => runWallSupplyFixture(t, true, true, false, false, false, true));
test('a mismatched receipt cannot prevent urgent hunger treatment', { timeout: 35000 },
  t => runWallSupplyFixture(t, false, false, false, false, false, true, true));
test('the planner stocks a dressing before building and retains the construction goal', { timeout: 25000 },
  t => runWallSupplyFixture(t, true));
test('a planner restart does not relearn a replayed non-latest route receipt', { timeout: 25000 },
  t => runWallSupplyFixture(t, false, false, true));
test('the planner pauses its saved construction stage while bleeding and resumes after treatment', { timeout: 55000 },
  t => runWallSupplyFixture(t, true, true));
test('a verified resource skill cannot displace urgent bleeding treatment', { timeout: 55000 },
  t => runWallSupplyFixture(t, true, true, false, false, true));
test('the bleeding planner crafts and separately picks up rags before resuming the saved project', { timeout: 55000 },
  t => runWallSupplyFixture(t, true, true, false, true));

test('the target-30 planner restores eligible saves and accounts for every held slot', { timeout: 50000 }, async t => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'sgc-roster-thirty-'));
  const checkout = join(root, 'checkout');
  const bridge = join(root, 'profiles', 'IsuSurvivor');
  const mission = 'mpmissions/empty.deerisle';
  let child;
  let exited;
  t.after(async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  await copyPlannerFixture(checkout);
  await writeFixture(root,
    [mission + '/expansion/settings/SpawnSettings.json', { SpawnLocations: [{ Name: 'fixture', Positions: [[148, 0, 150]] }] }],
    [mission + '/env/zombie_territories.xml', '<zone name="InfectedVillage" x="220" z="220" />'],
    [mission + '/mapgrouppos.xml', '<group name="Land_House" pos="168 1 150" />'],
    [mission + '/db/types.xml', '<type name="Nail"><nominal>1</nominal></type>']);

  const slots = Array.from({ length: 27 }, (_, index) => 'sgcworld' + String(index + 1).padStart(2, '0'));
  const canRestore = new Set(slots.slice(0, 14));
  const guarded = ['sgcworld17', 'sgcworld18', 'sgcworld20'];
  const unreadableMemory = new Map([['sgcworld15', '{"recent":['], ['sgcworld16', 'null']]);
  const prior = new Map();
  const current = new Map();
  const epoch = Date.now() - 4500;
  const snapshot = (slot, alive = 1, spawned = 1, status = 'idle') => ({
    uptime: 180,
    npc: { alive, spawned, fighting: 1, name: 'Saved ' + slot, sgc_team: 'sgc-squad-47', sgc_faction: 'civilian',
      health: alive ? 84 : 0, water: 2750, energy: 3250, pos_x: 146, pos_y: 1, pos_z: 150 },
    command: { id: 'receipt-' + slot, action: status === 'idle' ? '' : 'sgc_restore_survivor', status },
    inventory: [], nearby: [], world: { time: '12:00' },
  });
  for (const [index, slot] of slots.entries()) {
    const id = index + 1;
    if (canRestore.has(slot) || id === 15 || id === 18 || id === 24) prior.set(slot, snapshot(slot, id === 24 ? 0 : 1));
    if (id === 19 || id === 20) current.set(slot, snapshot(slot));
    if (id === 21 || id === 22) current.set(slot, snapshot(slot, 0, 0, id === 21 ? 'failed' : 'running'));
    if (id === 23) current.set(slot, snapshot(slot, 0, 1));
    if (id !== 16 && id !== 17 && id !== 25) {
      const archiveFile = id === 26 ? '1.bin' : 'group.bin';
      await writeFixture(root, [mission + '/storage_1/expansion/ai/SGC_' + slot + '/' + archiveFile, 'fixture archive']);
    }
  }
  for (const slot of guarded) {
    await writeFixture(root, ['profiles/IsuSurvivor/sgc-restore-attempted_' + slot + '.txt', 'fixture-attempt-' + slot]);
  }
  for (const [slot, bytes] of unreadableMemory) {
    await writeFixture(root, ['profiles/IsuSurvivor/sgc_world_memory_' + slot + '.json', bytes]);
  }
  for (const [slot, state] of prior) {
    await writeFixture(root, ['profiles/IsuSurvivor/state_' + slot + '.json', state]);
    const written = new Date(epoch - 75000);
    await utimes(join(bridge, 'state_' + slot + '.json'), written, written);
  }
  await writeFixture(root, ['profiles/IsuSurvivor/state_sgcworld27.json', '{unreadable']);
  for (const anchor of ['viktor', 'birgit']) current.set(anchor, snapshot(anchor));
  const staleCompanion = 'profiles/IsuSurvivor/state_hanna.json';
  await writeFixture(root, [staleCompanion, snapshot('hanna', 0)]);
  const oldCompanion = new Date(epoch - 200000);
  await utimes(join(root, staleCompanion), oldCompanion, oldCompanion);
  async function refreshHeartbeat() {
    const uptime = (Date.now() - epoch) / 1000;
    for (const [slot, state] of current) {
      const path = join(bridge, 'state_' + slot + '.json');
      await writeFile(path + '.fixture-tmp', JSON.stringify({ ...state, uptime }));
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(path + '.fixture-tmp', path);
          break;
        } catch (error) {
          if (!['EACCES', 'EBUSY', 'EPERM'].includes(error.code) || attempt >= 4) throw error;
          await delay(25 * (attempt + 1));
        }
      }
    }
  }
  await refreshHeartbeat();
  child = spawn(process.execPath, [join(checkout, 'tools', 'sgc_world_population.mjs'), '--apply', '--target=30'],
    { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });

  const restored = new Set();
  let newAdmission = false;
  const metricsPath = join(bridge, 'sgc_planner_metrics.json');
  const deadline = Date.now() + 40000;
  let nextHeartbeat = Date.now();
  let recovery;
  let workload;
  while (!recovery && Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    assert.equal(await readMailbox(join(bridge, 'commands_hanna.json')), null, 'Stale companion must stay held.');
    for (const slot of slots) {
      const mailbox = join(bridge, 'commands_' + slot + '.json');
      const command = await readMailbox(mailbox);
      if (!command) continue;
      if (slot === 'sgcworld25') {
        assert.equal(newAdmission, false, 'Unexpected second command for the newly admitted slot.');
        assert.equal(command.action, 'spawn');
        assert.deepEqual({ x: command.x, y: command.y, z: command.z }, { x: 148, y: 0, z: 150 });
        const state = snapshot(slot);
        current.set(slot, { ...state, npc: { ...state.npc, name: command.text, sgc_team: command.target, sgc_faction: command.faction },
          command: { ...command, status: 'done' } });
        newAdmission = true;
        await unlink(mailbox);
        continue;
      }
      if (slot === 'sgcworld23') {
        assert.equal(command.action, 'spawn');
        assert.equal(command.text, 'Saved sgcworld23');
        const state = snapshot(slot);
        current.set(slot, { ...state, npc: { ...state.npc, name: command.text, sgc_team: command.target, sgc_faction: command.faction },
          command: { ...command, status: 'done' } });
        await unlink(mailbox);
        continue;
      }
      assert.ok(canRestore.has(slot) && !restored.has(slot), 'Unexpected second or held-slot command for ' + slot);
      assert.equal(command.action, 'sgc_restore_survivor');
      const state = prior.get(slot);
      assert.equal(command.text, state.npc.name);
      assert.equal(command.target, state.npc.sgc_team);
      assert.equal(command.faction, state.npc.sgc_faction);
      current.set(slot, { ...state, command: { ...command, status: 'done' } });
      restored.add(slot);
      await unlink(mailbox);
    }
    if (Date.now() >= nextHeartbeat) {
      await refreshHeartbeat();
      nextHeartbeat = Date.now() + 900;
    }
    try {
      ({ rosterRecovery: recovery, workload } = await readJson(metricsPath));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!recovery) await delay(70);
  }
  assert.deepEqual(restored, canRestore, log);
  assert.equal(newAdmission, true, log);
  assert.equal(await readMailbox(join(bridge, 'commands_sgcworld24.json')), null, 'A historical death must not be replaced from an old snapshot.');
  assert.equal(recovery?.slots, 27, log);
  assert.equal(recovery.probationCohorts, 5, 'The final held-only cohort must not delay the active roster.');
  assert.deepEqual(recovery.counts, {
    admitted: 17,
    strategic_memory_unreadable: 2,
    restore_review_required: 2,
    restore_refused: 1,
    restore_pending: 1,
    archive_unusable: 1,
    recorded_death_review: 2,
    snapshot_unreadable: 1,
  });
  for (const slot of guarded) {
    assert.equal(await readFile(join(bridge, 'sgc-restore-attempted_' + slot + '.txt'), 'utf8'), 'fixture-attempt-' + slot);
  }
  for (const [slot, bytes] of unreadableMemory) {
    assert.equal(await readFile(join(bridge, 'sgc_world_memory_' + slot + '.json'), 'utf8'), bytes);
  }
  assert.equal(workload.strategicMemory.readFailures, 2);
});
