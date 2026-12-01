import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const tools = ['sgc_world_population', 'sgc_agent_profiles', 'sgc_agent_decisions', 'sgc_expeditions',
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
  const headquarters = slots.map((slot, index) => ({ kind: 'headquarters', x: 144, z: 150, id: 'hq-' + index, slot }));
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
  const canRestore = new Set(slots.slice(0, 18));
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
    if (id <= 18 || (id >= 24 && id <= 26)) prior.set(slot, snapshot(slot, id === 24 ? 0 : 1));
    if (id === 19 || id === 20) current.set(slot, snapshot(slot));
    if (id === 21 || id === 22) current.set(slot, snapshot(slot, 0, 0, id === 21 ? 'failed' : 'running'));
    if (id === 23) current.set(slot, snapshot(slot, 0, 1));
    if (id !== 25) {
      await writeFixture(root, [mission + '/storage_1/expansion/ai/SGC_' + slot + '/group.bin', id === 26 ? '' : 'fixture archive']);
    }
  }
  for (const [slot, state] of prior) {
    await writeFixture(root, ['profiles/IsuSurvivor/state_' + slot + '.json', state]);
    const written = new Date(epoch - 75000);
    await utimes(join(bridge, 'state_' + slot + '.json'), written, written);
  }
  await writeFixture(root, ['profiles/IsuSurvivor/state_sgcworld27.json', '{unreadable']);
  for (const anchor of ['viktor', 'birgit', 'hanna']) current.set(anchor, snapshot(anchor));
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
  const metricsPath = join(bridge, 'sgc_planner_metrics.json');
  const deadline = Date.now() + 40000;
  let nextHeartbeat = Date.now();
  let recovery;
  while (!recovery && Date.now() < deadline) {
    assert.equal(child.exitCode, null, log);
    for (const slot of slots) {
      const mailbox = join(bridge, 'commands_' + slot + '.json');
      const command = await readMailbox(mailbox);
      if (!command) continue;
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
      recovery = (await readJson(metricsPath)).rosterRecovery;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!recovery) await delay(70);
  }
  assert.deepEqual(restored, canRestore, log);
  assert.equal(recovery?.slots, 27, log);
  assert.equal(recovery.probationCohorts, 4, 'The final two held-only cohorts must not delay the active roster.');
  assert.deepEqual(recovery.counts, {
    admitted: 20,
    restore_refused: 1,
    restore_pending: 1,
    recorded_death_review: 2,
    archive_missing_for_saved_slot: 1,
    archive_unusable: 1,
    snapshot_unreadable: 1,
  });
});
