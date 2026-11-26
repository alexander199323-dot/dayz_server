import { randomUUID } from 'node:crypto';
import { loadTraderDirectory, sellersFor } from './sgc_trader_directory.mjs';
import { link, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadReasoningSettings } from './sgc_reasoning.mjs';

const configPath = process.env.SGC_PILOT_CONFIG || new URL('../arena/sgc-viktor-pilot.json', import.meta.url);
const config = JSON.parse(await readFile(configPath, 'utf8'));
if (!/^[a-z0-9_]+$/.test(config.slot)) throw new Error('Invalid survivor slot');
const profiles = JSON.parse(await readFile(new URL('../arena/sgc-survivor-personalities.json', import.meta.url), 'utf8'));
config.personality = { ...config.personality, ...profiles[config.slot] };
const bridge = resolve(process.env.SGC_BRIDGE_DIR || fileURLToPath(new URL('../../profiles/IsuSurvivor', import.meta.url)));
const statePath = resolve(bridge, `state_${config.slot}.json`);
const mailbox = resolve(bridge, `commands_${config.slot}.json`);
const kitClass = 'FenceKit';
let nextSurveyAt = 0;
let lastRestoreEpoch = Number.NEGATIVE_INFINITY;
let lastMissionState;
let nextBsAttemptAt = 0;
let activeSupplySite;
let pendingSupplyRoute;
let nextRouteAt = 0;
let nextSawAt = 0;
const routeMemoryPath = resolve(bridge, 'sgc_supply_memory_' + config.slot + '.json');
const remembered = config.supplyRoute?.length
  ? await readFile(routeMemoryPath, 'utf8').then(JSON.parse).catch(() => null)
  : null;
const supplyMemory = remembered && remembered.sites && typeof remembered.sites === 'object'
  ? remembered : { sites: {} };
const traderDirectory = config.marketSurvey === true ? await loadTraderDirectory().catch(error => {
  console.error(JSON.stringify({ state: 'market_directory_unavailable', reason: error.message }));
  return [];
}) : [];
const bsReceiptPath = resolve(bridge, 'sgc_bs_' + config.slot + '_completed.json');
const priorBsSteps = config.bsConstruction?.length
  ? await readFile(bsReceiptPath, 'utf8').then(JSON.parse).catch(() => [])
  : [];
const completedBsSteps = new Set(Array.isArray(priorBsSteps)
  ? priorBsSteps.filter(id => config.bsConstruction?.some(step => step.id === id))
  : []);

async function readState() {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      if (Date.now() - (await stat(statePath)).mtimeMs > 6000) {
        throw new Error('Survivor bridge state is stale');
      }
      return state;
    } catch (error) {
      if (!(error instanceof SyntaxError) || attempt === 3) throw error;
      await delay(200);
    }
  }
}

function routeKey(point) {
  return point.x + ':' + point.z;
}

async function saveSupplyMemory() {
  const temporary = routeMemoryPath + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(supplyMemory), { flag: 'wx' });
  try {
    await rename(temporary, routeMemoryPath);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

async function confirmSupplyRoute(command) {
  if (command.id !== pendingSupplyRoute?.id || !['done', 'failed'].includes(command.status)) return;
  const key = routeKey(pendingSupplyRoute.point);
  const record = supplyMemory.sites[key] ?? { visits: 0, finds: 0, failed: 0 };
  record.lastAt = Date.now();
  if (command.status === 'done') {
    record.visits += 1;
    activeSupplySite = pendingSupplyRoute.point;
  } else {
    record.failed += 1;
  }
  supplyMemory.sites[key] = record;
  pendingSupplyRoute = null;
  await saveSupplyMemory();
}

function observe(state) {
  const npc = state.npc;
  const distance = Math.hypot(npc.pos_x - config.site.x, npc.pos_z - config.site.z);
  const stagingDistance = Math.hypot(npc.pos_x - config.stagingPoint.x, npc.pos_z - config.stagingPoint.z);
  const hasKit = state.inventory.some(item => item.classname === kitClass) || npc.in_hands === kitClass;
  const readyToSurvey = hasKit || config.surveyWithoutKit === true;
  const missionItems = config.mission?.collect ?? [];
  const hasMissionItem = state.inventory.some(item => missionItems.includes(item.classname))
    || missionItems.includes(npc.in_hands);
  const mission = config.mission && {
    id: config.mission.id,
    state: !hasMissionItem ? 'collect' : distance > 8 && lastMissionState !== 'completed' ? 'return' : 'completed',
  };
  const nearbyKit = state.nearby.some(item => item.kind === 'item' && item.classname === kitClass && item.distance <= 10);
  const calm = npc.alive && !npc.fighting && !npc.unconscious && state.command.status !== 'running';
  const supply = state.nearby.find(item => item.kind === 'item' && item.distance <= 15
    && (config.scoutSupplies ?? []).includes(item.classname)
    && npc.in_hands !== item.classname
    && !state.inventory.some(carried => carried.classname === item.classname));
  const stockName = name => ({ HandSaw: 'Hacksaw', WoodAxe: 'Hatchet' }[name] ?? name);
  const carriedQuantity = new Map();
  for (const stack of state.inventory) {
    const name = stockName(stack.classname);
    carriedQuantity.set(name, (carriedQuantity.get(name) ?? 0) + Math.max(1, stack.quantity));
  }
  const currentBuild = config.bsConstruction?.find(step => !completedBsSteps.has(step.id)
    && !state.nearby.some(entity => entity.classname === step.result
      && Math.hypot(entity.x - step.site.x, entity.z - step.site.z) <= 0.65));
  const buildReady = currentBuild && !currentBuild.paused && Object.entries(currentBuild.stock)
    .every(([name, amount]) => (carriedQuantity.get(name) ?? 0) >= amount);
  const route = config.supplyRoute ?? [];
  const stock = config.campStock ?? {};
  const deficits = Object.entries(stock).filter(([name, target]) => (carriedQuantity.get(name) ?? 0) < target);
  const shortOnSupplies = deficits.length > 0;
  const now = Date.now();
  const routeChoices = route.filter(point => Math.hypot(npc.pos_x - point.x, npc.pos_z - point.z) > 12);
  const supplySite = routeChoices.map(point => {
    const memory = supplyMemory.sites[routeKey(point)];
    const age = Math.min(1, (now - (memory?.lastAt ?? 0)) / 600000);
    const score = age * 2 + ((memory?.finds ?? 0) + 1) / ((memory?.visits ?? 0) + (memory?.failed ?? 0) + 2);
    return { point, score };
  }).sort((a, b) => b.score - a.score)[0]?.point;
  const marketItem = deficits.find(([name]) => name === 'Hacksaw' || name === 'Hatchet' || name === 'WoodenPlank')?.[0];
  const supplier = marketItem && sellersFor(traderDirectory, marketItem, { x: config.site.x, z: config.site.z })[0];
  const marketLead = supplier && {
    item: marketItem, trader: supplier.id, distance: supplier.distance, priceRange: [supplier.minPrice, supplier.maxPrice],
    cashUnits: carriedQuantity.get('ExpansionBanknoteHryvnia') ?? 0,
  };
  const hasSaw = state.inventory.some(item => ['Hacksaw', 'HandSaw'].includes(item.classname) && item.health > 0);
  const needsPlanks = (carriedQuantity.get('WoodenPlank') ?? 0) < (stock.WoodenPlank ?? 0);
  const material = state.nearby.find(item => {
    const name = stockName(item.classname);
    const target = config.campStock?.[name];
    if (item.kind !== 'item' || item.distance > (route.length ? 22 : 10) || !Number.isFinite(target)) return false;
    const carried = carriedQuantity.get(name) ?? 0;
    return carried < target;
  });
  const blueprintStage = config.bsBlueprint === true
    ? state.inventory.some(item => item.classname === 'BSBB_Blueprint') ? 'ready'
      : state.inventory.some(item => item.classname === 'Paper' && item.health > 0) ? 'draw'
      : state.nearby.some(item => item.kind === 'item' && item.classname === 'Paper' && item.distance <= 15) ? 'collect'
      : 'search'
    : undefined;
  const options = ['wait'];
  if (calm && distance <= (config.siteRadius ?? 60) && blueprintStage === 'collect') options.push('collect_blueprint_paper');
  if (calm && blueprintStage === 'draw') options.push('draw_bs_blueprint');
  if (calm && blueprintStage === 'ready' && buildReady && Date.now() >= nextBsAttemptAt && distance <= (config.siteRadius ?? 60)) {
    const atBuildSite = Math.hypot(npc.pos_x - currentBuild.approach.x, npc.pos_z - currentBuild.approach.z) <= 1.25;
    options.push(atBuildSite ? 'place_bs_piece' : 'approach_bs_site');
  }
  if (calm && supplySite && shortOnSupplies && !material && Date.now() >= nextRouteAt) options.push('explore_supply_route');
  if (calm && config.sawPlanks && hasSaw && needsPlanks && Date.now() >= nextSawAt
    && (carriedQuantity.get('WoodenLog') ?? 0) > 0 && material?.classname !== 'WoodenPlank') options.push('saw_planks');
  if (calm && ((!route.length && distance > 8 && distance <= (config.siteRadius ?? 60)) || (route.length && !shortOnSupplies && distance > 8))) options.push('return_to_site');
  if (calm && config.collectFenceKit !== false && !hasKit && nearbyKit && distance <= 12) options.push('collect_fence_kit');
  if (calm && readyToSurvey && distance <= 8 && stagingDistance > 3) options.push('approach_staging_point');
  if (calm && readyToSurvey && stagingDistance <= 3 && Date.now() >= nextSurveyAt) options.push('survey_site');
  if (calm && distance <= 8 && supply && (!mission || mission.state === 'collect')) options.push('collect_scout_supply');
  if (calm && (route.length || distance <= 12) && material) options.push('collect_camp_material');
  if (calm && npc.water < 1400 && state.inventory.some(item => item.liquid_safe && item.quantity > 0)) options.push('drink');
  if (calm && npc.energy < 1400 && state.inventory.some(item => item.food_safe && item.quantity > 0)) options.push('eat');
  return { alive: Boolean(npc.alive), calm: Boolean(calm), distance: Math.round(distance), hasKit, nearbyKit, supply: supply?.classname, material: material?.classname, blueprintStage, supplySite, marketLead, lastSupply: supplyMemory.lastSupply?.item, buildStep: currentBuild?.id, mission, options };
}


const watch = process.argv.includes('--watch');
const apply = watch || process.argv.includes('--apply');
let idle = false;
const reasoningSettings = await loadReasoningSettings().catch(() => null);

async function chooseGoal(before) {
  if (!reasoningSettings || before.options.length < 2) return {};
  const response = await fetch('http://127.0.0.1:' + reasoningSettings.coordinatorPort + '/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(reasoningSettings.queueWaitMs + reasoningSettings.primary.timeoutMs
      + reasoningSettings.fallback.timeoutMs + 1000),
    body: JSON.stringify({
      slot: config.slot, priority: 'strategic', options: before.options,
      context: JSON.stringify({ personality: config.personality, distance: before.distance, hasKit: before.hasKit,
        blueprint: before.blueprintStage, material: before.material, mission: before.mission?.state }),
    }),
  });
  if (!response.ok) return {};
  const { goal, model, backend } = await response.json();
  return before.options.includes(goal) ? { model, modelGoal: goal, backend } : {};
}

async function publishArenaStatus() {
  const slots = config.publishArenaStatus;
  if (!slots?.length) return;
  const health = await fetch('http://127.0.0.1:8080/health', { signal: AbortSignal.timeout(3000) }).catch(() => null);
  const observations = await Promise.all(slots.map(async slot => {
    const path = resolve(bridge, `state_${slot}.json`);
    try {
      const state = JSON.parse(await readFile(path, 'utf8'));
      return state.npc.alive && Date.now() - (await stat(path)).mtimeMs <= 6000;
    } catch {
      return false;
    }
  }));
  const count = observations.filter(Boolean).length;
  const status = health?.ok && count
    ? `RUNNING - SGC Local Qwen | ${count}/${slots.length} survivors`
    : `WAITING - SGC Local Qwen | ${count}/${slots.length} survivors`;
  const temporary = resolve(bridge, 'sgc_arena_status.tmp');
  const time = new Date().toISOString().slice(11, 16) + ' UTC';
  await writeFile(temporary, `${status} | ${time}\n`);
  await rename(temporary, resolve(bridge, 'arena_status.txt'));
}

async function queueAction(action) {
  const id = `sgc-${randomUUID()}`;
  const temporary = resolve(bridge, `${id}.tmp`);
  await writeFile(temporary, JSON.stringify({ commands: [{ id, x: 0, y: 0, z: 0, text: '', loadout: '', ...action }] }), { flag: 'wx' });
  try {
    await link(temporary, mailbox);
  } finally {
    await unlink(temporary);
  }
  return id;
}

async function restoreAfterRestart() {
  if (!watch || !config.nativeRestore) return;
  const anchor = resolve(bridge, 'state_viktor.json');
  const anchorInfo = await stat(anchor).catch(() => null);
  if (!anchorInfo || Date.now() - anchorInfo.mtimeMs > 6000) return;
  const anchorState = JSON.parse(await readFile(anchor, 'utf8'));
  if (!Number.isFinite(anchorState.uptime)) return;
  const epoch = anchorInfo.mtimeMs - anchorState.uptime * 1000;
  if (epoch <= lastRestoreEpoch + 15000) return;

  const localInfo = await stat(statePath).catch(() => null);
  if (localInfo && localInfo.mtimeMs >= epoch) {
    const local = JSON.parse(await readFile(statePath, 'utf8'));
    if (local.npc.spawned || local.command.action === 'despawn') return;
  }

  const save = fileURLToPath(new URL(`../../mpmissions/empty.deerisle/storage_1/expansion/ai/SGC_${config.slot}/group.bin`, import.meta.url));
  const enabled = await Promise.all([
    stat(save).catch(() => null),
    stat(resolve(bridge, 'sgc-persistence-test.txt')).catch(() => null),
  ]);
  if (enabled.some(value => !value)) return;

  const id = await queueAction({ action: 'sgc_test_restore_survivor' });
  lastRestoreEpoch = epoch;
  console.log(JSON.stringify({ state: 'requested_native_restore', id, slot: config.slot }));
}

async function tick() {
  const state = await readState();
  await confirmSupplyRoute(state.command);
  const before = observe(state);
  if (before.mission && before.mission.state !== lastMissionState) {
    lastMissionState = before.mission.state;
    console.log(JSON.stringify({ mission: before.mission, slot: config.slot }));
  }
  if (watch && before.options.length === 1) {
    if (!idle) console.log(JSON.stringify({ state: 'waiting', observation: before }));
    idle = true;
    return;
  }
  idle = false;
  const recovery = ['drink', 'eat', 'collect_fence_kit', 'collect_scout_supply'].find(goal => before.options.includes(goal));
  const fallback = ['collect_camp_material', 'return_to_site', 'approach_staging_point', 'survey_site']
    .find(available => before.options.includes(available));
  const blueprintStep = ['draw_bs_blueprint', 'collect_blueprint_paper'].find(step => before.options.includes(step));
  const constructionStep = ['place_bs_piece', 'approach_bs_site'].find(step => before.options.includes(step));
  const supplyStep = ['collect_camp_material', 'saw_planks', 'explore_supply_route'].find(step => before.options.includes(step));
  const immediate = recovery || blueprintStep || constructionStep || supplyStep;
  const { model, modelGoal, backend } = immediate ? {} : await chooseGoal(before).catch(() => ({}));
  const goal = immediate || (modelGoal !== 'wait' ? modelGoal : undefined)
    || (before.blueprintStage === 'search' && before.options.includes('survey_site') ? 'survey_site' : undefined)
    || (!model ? fallback : undefined) || 'wait';
  console.log(JSON.stringify({ model, modelGoal, backend, goal, observation: before }));

  if (apply && goal !== 'wait') {
    const latest = observe(await readState());
    if (!latest.options.includes(goal) || (goal === 'collect_scout_supply' && latest.supply !== before.supply)
      || (goal === 'collect_camp_material' && latest.material !== before.material)
      || (constructionStep === goal && latest.buildStep !== before.buildStep)) {
      throw new Error('Survivor state changed before the decision could be applied');
    }
    const destinations = {
      return_to_site: config.site,
      approach_staging_point: config.stagingPoint,
      survey_site: config.surveyPoint,
    };
    let action = { action: goal, x: 0, y: 0, z: 0, text: '' };
    if (goal === 'collect_fence_kit' || goal === 'collect_scout_supply') {
      action = { ...action, action: 'pickup', text: goal === 'collect_fence_kit' ? kitClass : before.supply };
    } else if (goal === 'collect_blueprint_paper') {
      action = { ...action, action: 'pickup', text: 'Paper' };
    } else if (goal === 'draw_bs_blueprint') {
      action = { ...action, action: 'sgc_draw_bs_blueprint' };
    } else if (goal === 'place_bs_piece' || goal === 'approach_bs_site') {
      const step = config.bsConstruction.find(candidate => candidate.id === latest.buildStep);
      action = goal === 'place_bs_piece'
        ? { ...action, action: step.action, ...step.site, text: step.mode ?? '' }
        : { ...action, action: 'move_to', ...step.approach };
      if (goal === 'place_bs_piece') nextBsAttemptAt = Date.now() + 90000;
    } else if (goal === 'explore_supply_route') {
      action = { ...action, action: 'move_to', ...latest.supplySite };
    } else if (goal === 'saw_planks') {
      action = { ...action, action: 'sgc_saw_planks' };
      nextSawAt = Date.now() + 120000;
    } else if (goal === 'collect_camp_material') {
      action = { ...action, action: 'pickup', text: latest.material };
    } else if (destinations[goal]) {
      action = { action: 'move_to', ...destinations[goal], text: '' };
    }
    const id = await queueAction(action);
    if (goal === 'explore_supply_route') {
      pendingSupplyRoute = { id, point: latest.supplySite };
      nextRouteAt = Date.now() + 45000;
    }
    if (goal === 'survey_site') nextSurveyAt = Date.now() + config.surveyCooldownSeconds * 1000;
    const receiptSeconds = goal === 'explore_supply_route' ? 75 : 30;
    for (let second = 0; second < receiptSeconds; second += 1) {
      await delay(1000);
      const { command } = await readState();
      if (command.id === id && ['done', 'failed'].includes(command.status)) {
        console.log(JSON.stringify({ id, status: command.status, detail: command.detail }));
        if (goal === 'explore_supply_route') await confirmSupplyRoute(command);
        if (command.status === 'done' && goal === 'collect_camp_material' && config.supplyRoute?.length) {
          const received = await readState();
          if (activeSupplySite && Math.hypot(received.npc.pos_x - activeSupplySite.x, received.npc.pos_z - activeSupplySite.z) <= 40) {
            const record = supplyMemory.sites[routeKey(activeSupplySite)];
            if (record) record.finds += 1;
          }
          supplyMemory.lastSupply = { item: latest.material, at: Date.now() };
          await saveSupplyMemory();
        }
        if (command.status === 'failed') throw new Error(command.detail || 'DayZ rejected the action');
        if (goal === 'place_bs_piece') {
          completedBsSteps.add(latest.buildStep);
          nextBsAttemptAt = 0;
          const temporary = bsReceiptPath + '.' + randomUUID() + '.tmp';
          await writeFile(temporary, JSON.stringify([...completedBsSteps]), { flag: 'wx' });
          try {
            await rename(temporary, bsReceiptPath);
          } catch (error) {
            await unlink(temporary);
            throw error;
          }
        }
        break;
      }
      if (second === receiptSeconds - 1) throw new Error('Bridge action still pending. Check its state before retrying.');
    }
  }
}

if (watch) {
  console.log(JSON.stringify({ state: 'watching', slot: config.slot, intervalSeconds: 30 }));
  for (;;) {
    try {
      await publishArenaStatus();
      await restoreAfterRestart();
      if (process.env.SGC_RESTORE_ONLY !== '1') await tick();
    } catch (error) {
      console.error(JSON.stringify({ state: 'paused', reason: error.message }));
    }
    await delay(30000);
  }
} else {
  await tick();
}
