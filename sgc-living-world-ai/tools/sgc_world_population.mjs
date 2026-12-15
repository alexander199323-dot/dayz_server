import { randomInt, randomUUID } from 'node:crypto';
import { loadTraderDirectory, sellersFor } from './sgc_trader_directory.mjs';
import { agentProfile } from './sgc_agent_profiles.mjs';
import { canRetryWeaponReload, dressingPickup, findLooseMagazineForUnload, hasReloadableAmmunition, hasUsableDressing,
  modelDecisionKey, projectWorkInterval, provisionNeed, provisionSupplies, rankGoals, receiptActionMismatch, shouldConsultModel,
  summarizePlannerWindow, spareRagRecipe, survivalGoal, survivalResponse, terminalReceipt, weaponReloadInventoryKey }
  from './sgc_agent_decisions.mjs';
import { constructionRouteWaypoint, exteriorWorkWaypoint, fieldRouteStrides, materialExpedition, nextExpeditionStep, recordExpeditionRoute, recordExpeditionStep, rememberWaypointFailure, routeLeg,
  shouldCountGoalPlanFailure, sharedExpeditionRouteWarnings, waypointAvailable }
  from './sgc_expeditions.mjs';
import { updateGoalPlan } from './sgc_goal_plan.mjs';
import { createReasoningRouter, loadReasoningSettings, serveReasoning } from './sgc_reasoning.mjs';
import { deathReplacementDue, observedSurvivorLifecycle, readSurvivorSnapshot, rosterRecoveryHold, rosterSnapshotState, rosterStartAction } from './sgc_snapshots.mjs';
import { chooseLocalRecipeStep, chooseResourceBox, expeditionResources, recipeOutputPickup, resourceBoxObservation, verifyResourceBoxOutcome }
  from './sgc_resource_knowledge.mjs';
import { activeHandoffApproach, assignSettlementBuilder, chooseSettlementWorker, constructionProgress, materialDeficits,
  materialHandoffOpen, planClanHandoff, reconcileMaterialHandoff, recoverConstructionJournal,
  reconcileMaterialReservations, recordConstructionReceipt, reserveConstructionStep, reserveMaterial,
  reserveHandoffApproach, reserveMaterialHandoff, settleConstructionStep, settleHandoffApproach,
  floorSupplyInventory, planSiteSupply, settlementAdditionalTarget, settlementAttachmentFields,
  settlementFoundationSite, settlementStage, settlementWallTarget, shouldAdvanceSettlementSite,
  starterBoxEnclosure, starterBoxAdditionalStages } from './sgc_settlements.mjs';
import { link, lstat, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { discoverSkill, emptyExperientialMemory, experientialDomainForGoal, normalizeExperientialMemory, recordExperience, recordSkillReuse,
  skillForGoal, supportsExperientialMemory }
  from './sgc_experiential_memory.mjs';

const server = fileURLToPath(new URL('../../', import.meta.url));
const bridge = resolve(server, 'profiles/IsuSurvivor');
let serverSession;
const snapshotWork = { calls: 0, readAttempts: 0, decoded: 0, missing: 0, unreadable: 0, wallMs: 0 };
const memoryWork = { reads: 0, readFailures: 0, readWallMs: 0, replacements: 0, replacementBytes: 0 };
const receiptLatencyBoundsMs = [100, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const receiptWork = {
  count: 0, dropped: 0, totalMs: 0, maxMs: 0, upperBoundsMs: receiptLatencyBoundsMs,
  buckets: Array(receiptLatencyBoundsMs.length + 1).fill(0),
};
const spawnSettings = JSON.parse((await readFile(
  resolve(server, 'mpmissions/empty.deerisle/expansion/settings/SpawnSettings.json'), 'utf8',
)).replace(/^\uFEFF/, ''));
const spawnPoints = [...new Map((spawnSettings.SpawnLocations ?? []).flatMap(location =>
  (location.Positions ?? []).filter(point => point.length === 3 && point.every(Number.isFinite) && point[0] > 0 && point[2] > 0)
    .map(([x, y, z]) => [x + ':' + z, { x, y, z, location: location.Name }]),
)).values()];
if (!spawnPoints.length) throw new Error('No valid Expansion spawn positions in SpawnSettings.json');
const territories = await readFile(resolve(server, 'mpmissions/empty.deerisle/env/zombie_territories.xml'), 'utf8');
const explorationSites = [...territories.matchAll(/<zone name="(InfectedCity|InfectedVillage|InfectedIndustrial|InfectedArmy)"[^>]*\bx="([\d.]+)"\s+z="([\d.]+)"/g)]
  .map(([, kind, x, z]) => ({ kind, x: Number(x), z: Number(z) }));
if (!explorationSites.length) throw new Error('No Deer Isle exploration sites');
const buildingMap = await readFile(resolve(server, 'mpmissions/empty.deerisle/mapgrouppos.xml'), 'utf8');
const lootBuildings = [...buildingMap.matchAll(/<group name="Land_(?:House|City|Village|Mil|Industrial)[^"]*" pos="([-\d.]+) [-\d.]+ ([-\d.]+)"/g)]
  .map(([, x, z]) => ({ x: Number(x), z: Number(z) }));
const lootTypes = await readFile(resolve(server, 'mpmissions/empty.deerisle/db/types.xml'), 'utf8');
const nominalLoot = new Map([...lootTypes.matchAll(/<type\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/type>/g)]
  .flatMap(([, name, settings]) => {
    const nominal = /<nominal>\s*(\d+)\s*<\/nominal>/.exec(settings);
    return nominal ? [[name, Number(nominal[1])]] : [];
  }));
const anchors = ['viktor', 'birgit', 'hanna'];
const target = Number(process.argv.find(arg => arg.startsWith('--target='))?.split('=')[1] ?? 30);
const apply = process.argv.includes('--apply');
const learnExpeditionRoutes = process.argv.includes('--learn-expedition-routes');
const shareExpeditionRoutes = learnExpeditionRoutes && process.argv.includes('--share-expedition-routes');
const traders = await loadTraderDirectory().catch(error => { console.error(error.message); return []; });
async function weaponClasses(categories) {
  const entries = await Promise.all(categories.map(category => readFile(resolve(server, 'profiles/ExpansionMod/Market', category + '.json'), 'utf8')
    .then(raw => JSON.parse(raw.replace(/^\uFEFF/, ''))).catch(() => ({ Items: [] }))));
  return new Set(entries.flatMap(category => category.Items.flatMap(item => [item.ClassName, ...(item.Variants ?? [])])
    .map(name => name.toLowerCase())));
}
const [assaultClasses, sniperClasses] = await Promise.all([
  weaponClasses(['Assault_Rifles', 'DF_Weapons_Rifle', 'BM_DF_Weapons_Rifle']),
  weaponClasses(['Sniper_Rifles', 'DF_Weapons_Sniper', 'BM_DF_Weapons_Sniper', 'BM_Sniper_Rifles']),
]);
if (!Number.isInteger(target) || target < anchors.length || target > 50) throw new Error('Target must be 3?50');

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

const roles = JSON.parse(await readFile(new URL('../arena/sgc-world-roles.json', import.meta.url), 'utf8'));
const profiles = roles.profiles;
const resourceCapabilities = roles.resourceCapabilities ?? [];
const nativeSpareRags = resourceCapabilities.includes('nativeSpareRags');
const clanDeliveryEnabled = resourceCapabilities.includes('nativeClanDelivery');
const individualProfiles = JSON.parse(await readFile(new URL('../arena/sgc-survivor-personalities.json', import.meta.url), 'utf8'));
let spawnCursor = randomInt(spawnPoints.length);
function nextSpawnPoint() {
  const point = spawnPoints[spawnCursor];
  spawnCursor = (spawnCursor + 1) % spawnPoints.length;
  return point;
}
const sites = JSON.parse(await readFile(new URL('../arena/sgc-hostile-squad-sites.json', import.meta.url), 'utf8'));
const bs = await readFile(resolve(server, 'profiles/BS_BaseBuilding/bs_config.json'), 'utf8')
  .then(raw => JSON.parse(raw.replace(/^\uFEFF/, ''))).catch(() => null);
const bsTerritory = await readFile(resolve(server, 'profiles/BS_BaseBuilding/bs_territory.json'), 'utf8')
  .then(raw => JSON.parse(raw.replace(/^\uFEFF/, ''))).catch(() => null);
const allowSetting = value => value === true || value === 1;
const bsFreeBuild = bsTerritory?.Territory?.System === 1 && allowSetting(bs?.FreeBuild?.Enabled)
  && allowSetting(bs?.Placement?.WorldCollision) && allowSetting(bsTerritory?.BSTerritory?.AllowBuildOutsideTerritory);
const buildingCost = className => bs?.CostOverrides?.find(entry => entry.ClassName === className)?.Materials ?? [];
const headquartersCost = buildingCost('BSBB_HQ_T1');
const foundationCost = buildingCost('BSBB_FOUND4_FR');
const floorCost = buildingCost('BSBB_FOUND4_T1');
const wallFrameCost = buildingCost('BSBB_WALL4_FR');
const wallCost = buildingCost('BSBB_WALL4_PLK');
const windowFrameCost = buildingCost('BSBB_WALLWIN_FR');
const windowCost = buildingCost('BSBB_WALLWIN_PLK');
const floorSupplyRadius = Number(bs?.Pieces?.MaterialsRadius);

function missingMaterials(cost, inventory) {
  const deficits = materialDeficits(cost, inventory);
  return cost.filter(material => deficits[material.ClassName] > 0);
}

function unfinishedFloor(project) {
  const { frames, floors } = constructionProgress(project);
  return frames.find(frame => !floors.some(floor => floor.x === frame.x && floor.z === frame.z));
}

function bsSiteWork(inventory, nearby, position, site, index, bill, freeBuild) {
  const stock = Boolean(freeBuild && site && floorSupplyRadius > 0);
  const offset = (index % 2 ? 1 : -1) * (stock ? 2.2 : 2.5);
  const stand = site && { x: site.x + offset, y: position.y, z: site.z };
  const near = site && distance(position, site) <= 3 && (!stock || distance(position, stand) <= 0.85);
  const approach = stand && { action: 'move_to', ...stand, y: 0,
    ...(stock && distance(position, stand) <= 20 && { text: 'sgc_floor_supply_approach' }) };
  const supply = planSiteSupply(bill, inventory, nearby, site, near ? position : stand, stock ? floorSupplyRadius : 0);
  return { stock, near, approach, ...supply };
}
const sizes = [1, 2, 3, 4, 1, 2, 3, 4, 3, 4, 4, 4, 4, 4, 4];
let squad = 0;
let member = 0;
const roster = Array.from({ length: target - anchors.length }, (_, i) => {
  const slot = 'sgcworld' + String(i + 1).padStart(2, '0');
  const personality = { ...profiles[i % profiles.length], ...individualProfiles[slot], identity: agentProfile(slot) };
  const site = sites[squad];
  const patrol = personality.skills.combat >= 4 ? site.military : site.patrol;
  const agent = {
    slot, personality, faction: 'raiders', team: 'sgc-squad-' + (squad + 1), campBuilder: member === 0,
    name: personality.identity.name,
    home: { ...site.home, x: site.home.x + member * 4, z: site.home.z + member * 3 },
    patrol: { ...patrol, x: patrol.x + member * 3 },
    military: site.military,
    outbound: true, nextDecision: 0, pending: null, returning: false,
  };
  if (++member === sizes[squad]) {
    squad += 1;
    member = 0;
  }
  return agent;
});

function countSnapshotReadAttempt() {
  snapshotWork.readAttempts += 1;
}

async function readSlot(slot) {
  const started = performance.now();
  snapshotWork.calls += 1;
  const entry = await readSurvivorSnapshot(resolve(bridge, 'state_' + slot + '.json'), undefined, countSnapshotReadAttempt);
  snapshotWork[entry === undefined ? 'unreadable' : entry === null ? 'missing' : 'decoded'] += 1;
  snapshotWork.wallMs += performance.now() - started;
  return entry;
}

function snapshotIsRecent(entry, now) {
  if (!Number.isFinite(entry?.written)) return false;
  const age = now - entry.written;
  return age >= 0 && age < 8000;
}

function currentObservation(entry, now = Date.now()) {
  return snapshotIsRecent(entry, now)
    && (!serverSession || entry.snapshot.sgc_session === serverSession);
}

function rosterState(entry, epoch) {
  return rosterSnapshotState(entry, { epoch, session: serverSession });
}

function freshAlive(entry) {
  return entry?.snapshot.npc.alive && currentObservation(entry);
}

async function issue(slot, action, id = 'sgc-world-' + randomUUID()) {
  const tmp = resolve(bridge, id + '.tmp');
  const mailbox = resolve(bridge, 'commands_' + slot + '.json');
  await writeFile(tmp, JSON.stringify({ commands: [{ id, x: 0, y: 0, z: 0, text: '', ...action,
    ...(serverSession && { sgc_session: serverSession }) }] }), { flag: 'wx' });
  try {
    await link(tmp, mailbox);
  } finally {
    await unlink(tmp);
  }
  return id;
}

async function waitForSpawn(agent, id, serverEpoch) {
  for (let i = 0; i < 20; i += 1) {
    const entry = await readSlot(agent.slot);
    const command = entry?.snapshot.command;
    if (command?.id === id && (serverEpoch === undefined || rosterState(entry, serverEpoch) === 'current')) {
      if (command.status === 'failed') throw new Error(agent.slot + ': ' + command.detail);
      if (freshAlive(entry) && entry.snapshot.npc.spawned && command.status === 'done') return;
    }
    await delay(1000);
  }
  throw new Error('No spawn receipt for ' + agent.slot);
}

const buildingSupplies = new Set(['Hacksaw', 'HandSaw', 'Hatchet', 'Hammer', 'WoodAxe', 'Nail', 'WoodenPlank', 'MetalWire', 'Rope']);
const transferableMaterials = new Set(['Paper', 'Nail', 'WoodenPlank', 'WoodenLog', 'MetalPlate', 'MetalWire', 'BurlapSack']);
const entryStages = Object.entries(starterBoxAdditionalStages);
const entryGoals = entryStages.flatMap(([, item]) => [item.goal, item.approach]);
const settlementTools = { headquarters: 'BSBB_Blueprint', frames: 'BSBB_Blueprint', floors: 'Hammer',
  wallFrames: 'BSBB_Blueprint', walls: 'Hammer', windowFrames: 'BSBB_Blueprint', windows: 'Hammer',
  ...Object.fromEntries(entryStages.map(([stage, item]) => [stage, item.tool])) };
const settlementCosts = { blueprint: [{ ClassName: 'Paper', Amount: 1 }],
  headquarters: headquartersCost, frames: foundationCost, floors: floorCost,
  wallFrames: wallFrameCost, walls: wallCost, windowFrames: windowFrameCost, windows: windowCost,
  ...Object.fromEntries(entryStages.map(([stage, item]) => [stage, buildingCost(item.classname)])) };
const memoriesByTeam = new Map();
const clanWork = new Map();
const clanReservations = new Map();
const constructionLedgers = new Map();
const reservationPath = team => resolve(bridge, 'sgc_reservations_' + team + '.json');
const constructionPath = team => resolve(bridge, 'sgc_construction_' + team + '.json');
const constructionSteps = {
  place_clan_hq: 'headquarters', place_clan_foundation: 'frame', finish_clan_floor: 'floor',
  place_clan_wall: 'wallFrame', finish_clan_wall: 'wall',
  place_clan_window: 'windowFrame', finish_clan_window: 'window',
  ...Object.fromEntries(entryStages.map(([, item]) => [item.goal, item.kind])),
};
const constructionWork = {
  approach_clan_site: { cost: headquartersCost, requires: 'BSBB_Blueprint', stage: 'headquarters' },
  place_clan_hq: { cost: headquartersCost, requires: 'BSBB_Blueprint', stage: 'headquarters' },
  approach_foundation: { cost: foundationCost, requires: 'BSBB_Blueprint', stage: 'frames' },
  place_clan_foundation: { cost: foundationCost, requires: 'BSBB_Blueprint', stage: 'frames' },
  approach_floor: { cost: floorCost, requires: 'Hammer', stage: 'floors' },
  finish_clan_floor: { cost: floorCost, requires: 'Hammer', stage: 'floors' },
  approach_wall: { cost: wallFrameCost, requires: 'BSBB_Blueprint', stage: 'wallFrames' },
  place_clan_wall: { cost: wallFrameCost, requires: 'BSBB_Blueprint', stage: 'wallFrames' },
  approach_wall_finish: { cost: wallCost, requires: 'Hammer', stage: 'walls' },
  finish_clan_wall: { cost: wallCost, requires: 'Hammer', stage: 'walls' },
  approach_window: { cost: windowFrameCost, requires: 'BSBB_Blueprint', stage: 'windowFrames' },
  place_clan_window: { cost: windowFrameCost, requires: 'BSBB_Blueprint', stage: 'windowFrames' },
  approach_window_finish: { cost: windowCost, requires: 'Hammer', stage: 'windows' },
  finish_clan_window: { cost: windowCost, requires: 'Hammer', stage: 'windows' },
  ...Object.fromEntries(entryStages.flatMap(([stage, item]) => [item.goal, item.approach].map(goal =>
    [goal, { cost: settlementCosts[stage], requires: item.tool, stage }]))),
};

async function savePlannerJson(file, data, strategicMemory = false) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  const contents = JSON.stringify(data);
  await writeFile(temporary, contents, { flag: 'wx' });
  try {
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, file); break; } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 3) throw error;
        await delay(25 * (attempt + 1));
      }
    }
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  if (strategicMemory) {
    memoryWork.replacements += 1;
    memoryWork.replacementBytes += Buffer.byteLength(contents);
  }
}

async function saveClanReservations(team, reservations) {
  await savePlannerJson(reservationPath(team), { version: 1, reservations });
  clanReservations.set(team, reservations);
}

function cannotBuild(npc) {
  return !npc.alive || npc.unconscious || npc.in_vehicle || npc.fighting || npc.bleeding
    || npc.health <= 50 || provisionNeed(npc) !== null;
}

async function assignBuilder(agent, goal, site) {
  const project = constructionLedgers.get(agent.team);
  if (!project || project.pendingPlacement) return null;
  const { cost, requires, stage } = constructionWork[goal];
  const incumbent = project.builderAssignment?.stage === stage ? project.builderAssignment : null;
  const candidates = await Promise.all(roster.filter(member => member.team === agent.team).map(async member => {
    const entry = await readSlot(member.slot);
    if (!freshAlive(entry) || member.returning || member.goalPlan?.status === 'abandoned') return null;
    const { npc, inventory, command, nearby } = entry.snapshot;
    const available = project.freeBuild && ['finish_clan_floor', 'place_clan_foundation',
      'place_clan_wall', 'finish_clan_wall', 'approach_wall', 'approach_wall_finish',
      'place_clan_window', 'finish_clan_window', 'approach_window', 'approach_window_finish', ...entryGoals].includes(goal)
      ? floorSupplyInventory(inventory, nearby ?? [], site,
        { x: npc.pos_x, y: npc.pos_y, z: npc.pos_z }, floorSupplyRadius) : inventory;
    if (cannotBuild(npc)
      || (command.status === 'running' && !(incumbent?.slot === member.slot && constructionWork[member.pending?.goal]))
      || !inventory.some(item => item.classname === requires && item.health > 0)
      || missingMaterials(cost, available).length) return null;
    return { slot: member.slot, live: true, fighting: npc.fighting, bleeding: npc.bleeding,
      position: { x: npc.pos_x, z: npc.pos_z }, profile: member.personality.identity };
  }));
  const next = assignSettlementBuilder(project, candidates.filter(Boolean), stage, site, Date.now());
  if (next !== project) {
    await savePlannerJson(constructionPath(agent.team), next);
    constructionLedgers.set(agent.team, next);
  }
  return next.builderAssignment?.slot;
}

function handoffObservation(slot, entry, resource) {
  if (!freshAlive(entry)) return null;
  const { seq, uptime, command, inventory } = entry.snapshot;
  return { slot, seq, uptime, command, live: true, inventory: inventory.filter(item => item.classname === resource) };
}

async function offerHandoff(agent, entry, ledger, allowApproach = false) {
  if (!resourceCapabilities.includes('nativeMaterialHandoff') || !ledger || ledger.pendingHandoff
    || !entry.snapshot.inventory.some(item => transferableMaterials.has(item.classname) && item.health > 0)) return null;
  const now = Date.now();
  const approach = clanDeliveryEnabled && activeHandoffApproach(ledger, now);
  if (approach && approach.from !== agent.slot) return null;
  const assignment = ledger.builderAssignment;
  const designated = clanWork.get(agent.team)?.slot;
  const candidate = (member, state) => {
    if (!freshAlive(state)) return null;
    const { npc, command, inventory } = state.snapshot;
    if (npc.unconscious || npc.in_vehicle || npc.bleeding || npc.fighting || npc.health <= 50
      || npc.energy < 1800 || npc.water < 1800 || command.status === 'running'
      || ![npc.pos_x, npc.pos_y, npc.pos_z].every(Number.isFinite)) return null;
    if (clanDeliveryEnabled && (member.returning || member.raidRetreat)) return null;
    return { slot: member.slot, team: member.team, live: true, inventory, goalPlan: member.goalPlan, command,
      profile: member.personality.identity, position: { x: npc.pos_x, y: npc.pos_y, z: npc.pos_z } };
  };
  const donor = candidate(agent, entry);
  if (!donor) return null;
  donor.materialReserve = Object.fromEntries((settlementCosts[agent.goalPlan?.stage] ?? [])
    .map(({ ClassName, Amount }) => [ClassName, Amount]));
  const teammates = roster.filter(member => member.team === agent.team && member.slot !== agent.slot);
  if (clanDeliveryEnabled) {
    const preferred = assignment?.expiresAt > now ? assignment.slot : designated;
    teammates.sort((a, b) => Number(b.slot === preferred) - Number(a.slot === preferred));
  }
  for (const member of teammates) {
    if (approach && approach.to !== member.slot) continue;
    if (member.goalPlan?.status !== 'active' || member.goalPlan.projectId !== ledger.projectId) continue;
    const state = await readSlot(member.slot);
    const recipient = candidate(member, state);
    if (!recipient) continue;
    const stage = member.goalPlan.stage;
    const builder = assignment?.expiresAt > now && assignment.stage === stage ? assignment.slot : member.slot;
    const observed = allowApproach && clanDeliveryEnabled && !ledger.pendingPlacement
      && (agent.nextHandoffApproachAt ?? 0) <= now && (entry.snapshot.nearby_age_ms ?? 0) <= 1500
      && entry.snapshot.nearby.some(entity =>
        entity.kind === 'ai' && entity.name === member.name && entity.distance <= 18
        && Math.hypot(entity.x - recipient.position.x, entity.y - recipient.position.y, entity.z - recipient.position.z) <= 2);
    const proposal = planClanHandoff(ledger, { donor, recipient, requirements: settlementCosts[stage] ?? [],
      tool: settlementTools[stage], builder, observed, enabled: clanDeliveryEnabled, now });
    if (!proposal) continue;
    if (proposal.approach) {
      if (!waypointAvailable(agent.waypointAvoidance, donor.position, proposal.approach, now)) continue;
      return { ...proposal, recipientCommand: recipient.command.id };
    }
    const { resource } = proposal.offer;
    return { ...proposal, before: {
      sender: handoffObservation(agent.slot, entry, resource),
      recipient: handoffObservation(member.slot, state, resource),
    } };
  }
  return null;
}
function wantedSupply(inventory) {
  if (!inventory.some(item => ['Hacksaw', 'HandSaw'].includes(item.classname))) return 'Hacksaw';
  if (!inventory.some(item => ['Hatchet', 'WoodAxe'].includes(item.classname))) return 'Hatchet';
  if (!inventory.some(item => item.classname === 'Nail' && item.quantity > 0)) return 'Nail';
  if (!inventory.some(item => item.classname === 'WoodenPlank' && item.quantity >= 3)) return 'WoodenPlank';
  return null;
}
function rememberTeamFind(agent, entry) {
  if (!entry || !['gather_weapon', 'gather_ammo', 'gather_camp_material'].includes(entry.goal)) return;
  if (![entry.x, entry.z, entry.at].every(Number.isFinite)) return;
  const team = memoriesByTeam.get(agent.team) ?? new Map();
  team.set(agent.slot, entry);
  memoriesByTeam.set(agent.team, team);
}
function fieldRoute(agent, origin, range, now) {
  agent.visitedSites ??= new Set();
  if (agent.explorationSite && distance(origin, agent.explorationSite) <= 24) {
    agent.visitedSites.add(agent.explorationSite);
    agent.explorationSite = null;
  }
  const strides = fieldRouteStrides(agent.waypointAvoidance, origin, range, now);
  const route = site => {
    for (const stride of strides) {
      const waypoint = routeLeg(origin, site, stride);
      if (waypointAvailable(agent.waypointAvoidance, origin, waypoint, now)) return { site, waypoint };
    }
    return null;
  };
  if (agent.explorationSite) {
    const current = route(agent.explorationSite);
    if (current) return current;
  }
  const candidates = explorationSites.flatMap(site => {
    const candidate = distance(origin, site) > 24 ? route(site) : null;
    return candidate ? [candidate] : [];
  });
  const unvisited = candidates.filter(candidate => !agent.visitedSites.has(candidate.site));
  if (!unvisited.length) agent.visitedSites.clear();
  const score = site => distance(origin, site) / (site.kind === 'InfectedArmy' && agent.personality.skills.combat >= 4 ? 1.25 : 1);
  const selected = (unvisited.length ? unvisited : candidates).reduce((best, candidate) =>
    !best || score(candidate.site) < score(best.site) ? candidate : best, null);
  agent.explorationSite = selected?.site ?? null;
  return selected;
}

const telemetryStarted = Date.now();
const telemetryEvents = [];
let nextTelemetryWrite = 0;
let reasoner;

function traceDecision(event) {
  telemetryEvents.push(event);
  console.log(JSON.stringify(event));
}

if (apply) {
  try {
    const settings = await loadReasoningSettings();
    reasoner = createReasoningRouter(settings, { onEvent: traceDecision });
    const coordinator = serveReasoning(reasoner, settings, [...anchors, ...roster.map(agent => agent.slot)]);
    coordinator.on('error', () => console.error('The loopback reasoning coordinator could not listen.'));
    void reasoner.refresh();
  } catch {
    console.error('Reasoning configuration unavailable. Use deterministic goal selection.');
  }
}

async function suspendActiveGoal(agent, npc, interruption) {
  agent.modelConsultation = null;
  const plan = agent.goalPlan;
  if (plan?.status !== 'active') return;
  const now = Date.now();
  agent.goalPlan = updateGoalPlan(plan, { projectId: plan.projectId, stage: plan.stage, missing: plan.missing,
    supported: true, interruption }, agent.personality.identity, now);
  const pending = agent.pending;
  const journaled = pending && (['seek_base_material', 'produce_build_material', 'approach_plank_pile', 'approach_timber_source'].includes(pending.goal)
    || pending.resourceProof || pending.site?.action === 'sgc_cut_spare_rags' || constructionSteps[pending.goal]);
  await rememberSupply(agent, null, null, npc, null, journaled ? pending : null);
  console.log(JSON.stringify({ event: 'goal_state', slot: agent.slot, at: now, plan: agent.goalPlan }));
}

function decisionReceiptEligible(entry) {
  if (!freshAlive(entry)) return false;
  const { npc, command } = entry.snapshot;
  return !npc.fighting && !npc.unconscious && !npc.in_vehicle && !npc.bleeding
    && (command?.status === 'done' || command?.status === 'failed');
}

function dropObservedReceipt(agent) {
  if (!agent.observedReceipt) return;
  receiptWork.dropped += 1;
  agent.observedReceipt = null;
}

async function act(agent, activeMembers = []) {
  const entry = await readSlot(agent.slot);
  let shared = constructionLedgers.get(agent.team);
  const assigned = shared?.builderAssignment;
  if (assigned?.slot === agent.slot && (assigned.expiresAt <= Date.now() || agent.returning
    || agent.goalPlan?.status === 'abandoned'
    || (currentObservation(entry) && cannotBuild(entry.snapshot.npc)))) {
    shared = { ...shared, builderAssignment: null };
    await savePlannerJson(constructionPath(agent.team), shared);
    constructionLedgers.set(agent.team, shared);
  }
  if (clanDeliveryEnabled && shared?.handoffApproach?.from === agent.slot && currentObservation(entry)) {
    const settled = settleHandoffApproach(shared, entry.snapshot.command);
    if (settled !== shared) {
      shared = settled;
      await savePlannerJson(constructionPath(agent.team), shared);
      constructionLedgers.set(agent.team, shared);
    }
  }
  let delivery = shared?.pendingHandoff;
  if (delivery?.offer.from === agent.slot) {
    const { to, resource } = delivery.offer;
    const command = currentObservation(entry) ? entry.snapshot.command : null;
    const observingPeer = materialHandoffOpen(delivery, Date.now())
      && (delivery.afterSender?.command?.status === 'done' || (command?.id === delivery.id && command.status === 'done'));
    const after = {
      sender: handoffObservation(agent.slot, entry, resource),
      recipient: observingPeer ? handoffObservation(to, await readSlot(to), resource) : null,
    };
    const reconciled = reconcileMaterialHandoff(shared, after, Date.now());
    if (reconciled !== shared) {
      await savePlannerJson(constructionPath(agent.team), reconciled);
      constructionLedgers.set(agent.team, reconciled);
      delivery = reconciled.pendingHandoff;
    }
  }
  const heldClaims = clanReservations.get(agent.team);
  if (heldClaims?.length) {
    const claims = reconcileMaterialReservations(heldClaims, agent.slot,
      currentObservation(entry) ? entry.snapshot : null, Date.now());
    if (claims.length !== heldClaims.length) await saveClanReservations(agent.team, claims);
  }
  const commandId = entry?.snapshot.command?.id;
  const eligibleReceipt = decisionReceiptEligible(entry)
    && !(delivery?.id === commandId && materialHandoffOpen(delivery, Date.now()));
  if (!eligibleReceipt || agent.observedReceipt?.id !== commandId) dropObservedReceipt(agent);
  if (eligibleReceipt && commandId && agent.pending?.id === commandId && !agent.observedReceipt) {
    agent.observedReceipt = { id: commandId, at: performance.now() };
  }
  if (!freshAlive(entry)) {
    agent.lastObservedAliveAt = 0;
    return;
  }
  agent.lastObservedAliveAt = Date.now();
  const { snapshot } = entry;
  const { npc, command, inventory, nearby } = snapshot;
  agent.lastObservedIdentityKey = experientialIdentityKey(agent, npc);
  if (npc.bleeding) await suspendActiveGoal(agent, npc, 'Bleeding interrupted the expedition.');
  const nowAtSnapshot = Date.now();
  if (nowAtSnapshot < agent.nextDecision) {
    const readyRags = command?.action === 'sgc_cut_spare_rags' && agent.pending?.id === commandId
      && command.status === 'done'
      && dressingPickup(npc, inventory, nearby, nowAtSnapshot, agent.survivalRetries, agent.failedLoot)?.classname === 'Rag';
    const readyExteriorRetry = eligibleReceipt && agent.pending?.id === commandId && agent.pending.site?.exteriorWork
      && command?.action === 'move_to' && command.status === 'failed'
      && !shouldCountGoalPlanFailure(command.action, command.detail)
      && nowAtSnapshot >= (agent.nextFloorSupplyAt ?? 0);
    if (!readyRags && !readyExteriorRetry) return;
  }
  if (npc.fighting || npc.unconscious || npc.in_vehicle) {
    if (!npc.bleeding) await suspendActiveGoal(agent, npc, npc.fighting ? 'Combat interrupted the expedition.'
      : 'The survivor cannot continue on foot.');
    return;
  }
  if (command.status === 'running') return;

  const latest = await readSlot(agent.slot);
  if (agent.observedReceipt && (!decisionReceiptEligible(latest)
    || latest.snapshot.command.id !== commandId)) dropObservedReceipt(agent);
  if (!freshAlive(latest) || latest.snapshot.command.id !== command.id || latest.snapshot.npc.fighting) return;

  const latestCommand = latest.snapshot.command;
  if (receiptActionMismatch(agent.pending, command) || receiptActionMismatch(agent.pending, latestCommand)) {
    const observed = receiptActionMismatch(agent.pending, latestCommand) ? latestCommand.action : command.action;
    const mismatch = JSON.stringify([command.id, agent.pending.site.action, observed ?? null]);
    if (agent.lastReceiptActionMismatch !== mismatch) {
      console.error(JSON.stringify({ event: 'receipt_action_mismatch', slot: agent.slot, id: command.id,
        expected: agent.pending.site.action, observed: observed ?? null }));
      agent.lastReceiptActionMismatch = mismatch;
    }
    if (!npc.bleeding && !provisionNeed(npc)) {
      agent.nextDecision = Date.now() + 1000;
      return;
    }
  } else {
    agent.lastReceiptActionMismatch = null;
  }
  if (latestCommand.action !== command.action || latestCommand.status !== command.status) return;
  const receipt = terminalReceipt(agent.pending, command);
  const awaitingHandoff = delivery?.id === receipt?.id && materialHandoffOpen(delivery, Date.now());
  if (receipt && !awaitingHandoff) {
    const receiptNpc = latest.snapshot.npc;
    let expeditionOutcome;
    const journalReceipt = receipt.status === 'failed' || !['patrol', 'check_position'].includes(receipt.goal);
    const previousMemory = journalReceipt ? (await readStrategicMemory(strategicMemoryPath(agent.slot))) ?? {} : undefined;
    if (receipt.goal === 'deliver_clan_material' && receipt.status === 'done'
      && !constructionLedgers.get(agent.team)?.handoffs?.some(handoff => handoff.id === receipt.id)) {
      receipt.status = 'failed';
      receipt.detail = 'The handoff requires confirmation in both inventories.';
    }
    if (receipt.goal === 'unpack_resource_box') {
      const proof = agent.pending.resourceProof;
      if (!proof || !verifyResourceBoxOutcome(proof.before,
        resourceBoxObservation(agent.slot, latest.snapshot, proof.box, proof.output.classname),
        receipt.id, proof.box, proof.output.classname, proof.output.quantity)) {
        if (receipt.status === 'done') receipt.detail = 'Server acknowledged unpacking, but inventory verification was inconclusive.';
        receipt.status = 'failed';
        if (agent.goalPlan) agent.goalPlan.failures++;
      }
    }
    const kind = constructionSteps[receipt.goal];
    const ledger = constructionLedgers.get(agent.team);
    if (kind) {
      let next = ledger;
      if (ledger?.pendingPlacement?.slot === agent.slot) {
        next = settleConstructionStep(ledger, command, Date.now());
      } else if (ledger && !ledger.pendingPlacement && receipt.status === 'done') {
        next = recordConstructionReceipt(ledger, {
          id: receipt.id, slot: agent.slot, step: { ...agent.pending.site, kind },
        }, command, Date.now());
      }
      if (next && next !== ledger) {
        await savePlannerJson(constructionPath(agent.team), next);
        constructionLedgers.set(agent.team, next);
      }
      if (receipt.status === 'done' && !next?.completed.some(step => step.id === receipt.id)) {
        receipt.status = 'failed';
        receipt.detail = 'No matching native construction piece was verified at the planned site. ' + receipt.detail;
      }
    }
    traceDecision({ event: 'action_receipt', slot: agent.slot, at: Date.now(), action: command.action, ...receipt });
    if (receipt.goal === 'seek_base_material') {
      receipt.action = command.action;
      expeditionOutcome = recordExpeditionStep(agent.constructionSearch, agent.pending, receipt, receiptNpc,
        Date.now(), agent.personality.identity);
      if (expeditionOutcome && receipt.status === 'failed' && agent.goalPlan
        && shouldCountGoalPlanFailure(command.action, receipt.detail)) agent.goalPlan.failures++;
    }
    if (receipt.status === 'failed' && agent.goalPlan
      && shouldCountGoalPlanFailure(command.action, receipt.detail)
      && ['approach_clan_site', 'approach_foundation', 'approach_floor', 'approach_wall', 'approach_wall_finish',
        'approach_window', 'approach_window_finish',
        'approach_timber_source', 'place_clan_hq', 'place_clan_foundation', 'finish_clan_floor',
        'place_clan_wall', 'finish_clan_wall', 'place_clan_window', 'finish_clan_window', ...entryGoals].includes(receipt.goal)) {
      agent.goalPlan.failures++;
      agent.goalPlan.blockedStep = { goal: receipt.goal, x: agent.pending.site?.x, z: agent.pending.site?.z,
        until: Date.now() + (6 - agent.personality.identity.riskTolerance) * 30000, detail: receipt.detail };
    }
    if (receipt.goal === 'reload_weapon') {
      if (receipt.status === 'done') {
        agent.failedReload = null;
      } else if (receipt.detail.includes('laedt gerade selbst nach')) {
        agent.nextReloadAt = Date.now() + 3000;
        agent.failedReload = null;
      } else {
        agent.failedReload = { inventoryKey: weaponReloadInventoryKey(latest.snapshot.inventory),
          retryAt: Date.now() + 5 * 60 * 1000 };
      }
    }
    if (receipt.status === 'failed') {
      if (agent.pending.survivalKey) {
        agent.survivalRetries ??= new Map();
        agent.survivalRetries.set(agent.pending.survivalKey, Date.now() + 45000);
        if (agent.survivalRetries.size > 24) agent.survivalRetries.delete(agent.survivalRetries.keys().next().value);
      }
      if ((['patrol', 'search_building', 'approach_clan_handoff', 'approach_clan_site'].includes(receipt.goal) || expeditionOutcome || agent.pending.site?.exteriorWork)
        && command.action === 'move_to') {
        agent.waypointAvoidance = rememberWaypointFailure(agent.waypointAvoidance,
          agent.pending.routeOrigin ?? { x: receiptNpc.pos_x, z: receiptNpc.pos_z },
          agent.pending.site, receipt.detail, agent.personality.identity, Date.now());
      }
      await rememberSupply(agent, receipt.goal, receipt.detail, receiptNpc, receipt, null, previousMemory);
    }
    if (command.status === 'failed' && ['pickup', 'wear', 'sgc_pickup_firearm', 'sgc_pickup_ammunition', 'sgc_attach_weapon_item', 'sgc_unload_magazine'].includes(agent.pending.site?.action)) {
      agent.failedLoot ??= new Map();
      agent.failedLoot.set(agent.pending.site.text, Date.now() + 90000);
      if (agent.failedLoot.size > 40) agent.failedLoot.delete(agent.failedLoot.keys().next().value);
    }
    if (agent.pending.goal === 'search_building') {
      agent.lastBuilding = agent.pending.building;
    }
    if (command.status === 'done' && agent.pending.goal === 'gather_mission_supply' && Date.now() >= (agent.nextSupplyRunAt ?? 0)) {
      agent.returning = true;
      agent.nextSupplyRunAt = Date.now() + 1800000;
    }
    if (command.status === 'done' && agent.pending.goal === 'return_with_supplies') {
      agent.returning = false;
      console.log(JSON.stringify({ event: 'mission_complete', slot: agent.slot, mission: 'supply_run' }));
    }
    if (agent.pending.goal === 'place_clan_hq') {
      if (receipt.status === 'done') agent.headquarters = agent.pending.site;
    }
    if (agent.pending.goal === 'place_clan_foundation' && receipt.status === 'done') {
      agent.foundationCount = (agent.foundationCount ?? 0) + 1;
    }
    if (agent.pending.goal === 'finish_clan_floor' && receipt.status === 'done') {
      agent.floorCount = (agent.floorCount ?? 0) + 1;
    }
    if (agent.pending.goal === 'raid_bs_entry' && command.status === 'done') {
      agent.raidRetreat = agent.pending.site;
    }
    if (receipt.status === 'failed' && ['approach_clan_site', 'place_clan_hq', 'approach_foundation', 'place_clan_foundation'].includes(receipt.goal)) {
      const project = constructionLedgers.get(agent.team);
      if (shouldAdvanceSettlementSite(project, receipt.goal)) {
        const next = { ...project, siteAttempt: Math.min(24, (project.siteAttempt ?? 0) + 1) };
        await savePlannerJson(constructionPath(agent.team), next);
        constructionLedgers.set(agent.team, next);
      }
    }
    if (receipt.status === 'done' && journalReceipt) {
      await rememberSupply(agent, receipt.goal, receipt.detail, receiptNpc, receipt, null, previousMemory);
    }
    agent.pending = null;
  }

  const skills = agent.personality.skills;
  const hasDressing = hasUsableDressing(inventory);
  const lootRadius = 9 + skills.scavenging * 2;
  const lootNow = Date.now();
  const dressing = !npc.bleeding && dressingPickup(npc, inventory, nearby, lootNow, agent.survivalRetries, agent.failedLoot);
  const stockRagRecipe = nativeSpareRags && !npc.bleeding && !dressing
    && spareRagRecipe(npc, inventory, lootNow, agent.survivalRetries);
  const reachableLoot = nearby.filter(entity => entity.kind === 'item' && entity.distance <= lootRadius
    && lootNow >= (agent.failedLoot?.get(entity.classname) ?? 0));
  const withinReach = reachableLoot.filter(entity => !inventory.some(carried => entity.classname === carried.classname));
  const { packaged: item, emergencyFruit, opener, drink } = provisionSupplies({ npc, inventory,
    reachableLoot: reachableLoot.filter(entity => Math.abs(entity.y - npc.pos_y) <= 1.2) });
  const survival = survivalResponse({ npc, inventory, nearby, food: item ?? emergencyFruit ?? opener, drink,
    retryAfter: agent.survivalRetries, lootRetryAfter: agent.failedLoot, now: lootNow, nativeSpareRags });
  const campMaterial = withinReach.find(entity => buildingSupplies.has(entity.classname));
  const need = wantedSupply(inventory);
  const market = need && sellersFor(traders, need, agent.home)[0];
  const missionSupply = Date.now() >= (agent.nextSupplyRunAt ?? 0)
    ? withinReach.find(entity => agent.personality.supplies.includes(entity.classname)
      && ((entity.classname === 'BandageDressing' && !hasDressing) || entity === item || entity === drink))
    : undefined;
  const firearms = inventory.filter(carried => carried.kind === 'firearm' && carried.health > 0);
  const weaponRole = item => assaultClasses.has(item.classname.toLowerCase()) ? 'assault'
    : sniperClasses.has(item.classname.toLowerCase()) ? 'sniper' : null;
  const primaryRole = firearms.length === 1 ? weaponRole(firearms[0]) : null;
  const complement = primaryRole
    ? withinReach.find(entity => entity.item_kind === 'firearm' && weaponRole(entity) && weaponRole(entity) !== primaryRole)
    : undefined;
  const weapon = complement ?? withinReach.find(entity => entity.item_kind === 'firearm' && weaponRole(entity))
    ?? withinReach.find(entity => entity.item_kind === 'firearm');
  const ammo = firearms.length
    && withinReach.find(entity => ['ammo', 'magazine'].includes(entity.item_kind));
  const attachment = firearms.length && withinReach.find(entity => entity.item_kind === 'attachment');
  const spareMagazine = firearms.length && findLooseMagazineForUnload(inventory, agent.failedLoot, Date.now());
  function improvesClothing(candidate) {
    if (!candidate.slot || !['Body', 'Legs', 'Feet', 'Headgear', 'Gloves', 'Vest', 'Back'].includes(candidate.slot)) return false;
    const worn = inventory.find(item => item.worn && item.slot === candidate.slot);
    const score = item => (item?.warmth ?? 0) * (npc.heat_comfort < 0 ? 10 : 4)
      + (item?.cargo_size ?? 0) * (0.5 + agent.personality.storageWeight);
    return score(candidate) > score(worn) + 1;
  }
  const clothes = withinReach.find(entity => entity.item_kind === 'clothing' && improvesClothing(entity));
  const upgrade = inventory.find(entity => entity.kind === 'clothing' && !entity.worn
    && entity.health > 0 && improvesClothing(entity)
    && Date.now() >= (agent.failedLoot?.get(entity.classname) ?? 0));

  const airdrop = Date.now() >= (agent.nextAirdropAt ?? 0)
    && nearby.some(entity => entity.classname?.startsWith('ExpansionAirdropContainer') && entity.distance <= 40);
  const actions = new Map();
  let buildNeed = [];
  const crew = clanWork.get(agent.team);
  const ledger = constructionLedgers.get(agent.team);
  const progress = constructionProgress(ledger);
  const canPlace = ledger && !ledger.pendingPlacement;
  const headquarters = progress.headquarters ?? crew?.headquarters;
  const foundationCount = progress.frames.length || crew?.foundationCount || 0;
  const floorCount = progress.floors.length || crew?.floorCount || 0;
  const blueprint = inventory.some(held => held.classname === 'BSBB_Blueprint' && held.health > 0);
  const stage = crew && settlementStage({ headquarters, frames: foundationCount, floors: floorCount,
    wallFrames: progress.wallFrames.length, walls: progress.walls.length,
    windowFrames: progress.windowFrames.length, windows: progress.windows.length }, blueprint, ledger?.freeBuild, ledger?.layout, progress);
  const entryStep = starterBoxAdditionalStages[stage];
  if (agent.raidRetreat) {
    const target = agent.raidRetreat;
    const dx = npc.pos_x - target.x;
    const dz = npc.pos_z - target.z;
    const length = Math.hypot(dx, dz);
    actions.set('leave_raid_site', {
      action: 'move_to', x: target.x + (length > 0.1 ? 30 * dx / length : 30),
      y: 0, z: target.z + (length > 0.1 ? 30 * dz / length : 0),
    });
  }
  if (survival?.action) actions.set(survival.goal, survival.action);
  if (Date.now() >= (agent.nextReloadAt ?? 0)
    && firearms.some(held => held.quantity < 6)
    && hasReloadableAmmunition(inventory)
    && canRetryWeaponReload(inventory, agent.failedReload, Date.now())) {
    actions.set('reload_weapon', { action: 'reload' });
  }
  if (agent.returning && !survival) {
    actions.set('return_with_supplies', { action: 'move_to', ...agent.home });
  } else {
    if (attachment) actions.set('attach_weapon_item', { action: 'sgc_attach_weapon_item', text: attachment.classname });
    if (spareMagazine && Date.now() >= (agent.nextUnloadAt ?? 0)) {
      actions.set('recover_cartridges', { action: 'sgc_unload_magazine', text: spareMagazine.classname });
    }
    if (Date.now() >= (agent.nextRaidAt ?? 0)) {
      const isCharge = item => /^BSBB_C4(?:Homemade|Heavy)$/i.test(item.classname);
      if (inventory.some(item => isCharge(item) && item.health > 0)) {
        const entry = nearby.find(item => /^BSBB_(?:DOOR|GATE)/i.test(item.classname) && item.distance <= 15);
        if (entry && entry.distance <= 2) {
          actions.set('raid_bs_entry', { action: 'sgc_raid_bs_entry', text: entry.classname, x: entry.x, y: entry.y, z: entry.z });
        } else if (entry) {
          actions.set('approach_raid_entry', { action: 'move_to', x: entry.x, y: entry.y, z: entry.z });
        }
      } else {
        const charge = withinReach.find(isCharge);
        if (charge) actions.set('gather_raid_charge', { action: 'pickup', text: charge.classname });
      }
    }
    const needsBlueprint = !crew || ['blueprint', 'frames', 'wallFrames', 'windowFrames'].includes(stage)
      || entryStep?.tool === 'BSBB_Blueprint';
    if (needsBlueprint && Date.now() >= (agent.nextBlueprintAt ?? 0)
      && !inventory.some(held => held.classname === 'BSBB_Blueprint' && held.health > 0)) {
      if (inventory.some(held => held.classname === 'Paper' && held.health > 0)) {
        actions.set('draw_blueprint', { action: 'sgc_draw_bs_blueprint' });
      } else if (Date.now() >= (agent.failedLoot?.get('Paper') ?? 0)
        && nearby.some(entity => entity.kind === 'item' && entity.classname === 'Paper'
          && entity.distance <= lootRadius && Math.abs(entity.y - npc.pos_y) <= 1.2)) {
        actions.set('gather_blueprint_paper', { action: 'pickup', text: 'Paper' });
      }
    }
    const contributing = Boolean(crew) && agent.personality.identity.ratings.build >= 1;
    if (contributing && needsBlueprint
      && !inventory.some(held => ['BSBB_Blueprint', 'Paper'].includes(held.classname) && held.health > 0)) {
      buildNeed = ['Paper'];
    }
    if (contributing && stage === 'headquarters' && headquartersCost.length
      && inventory.some(held => held.classname === 'BSBB_Blueprint' && held.health > 0)) {
      const missing = missingMaterials(headquartersCost, inventory);
      buildNeed = missing.map(material => material.ClassName);
      const material = nearby.find(entity => entity.kind === 'item' && entity.distance <= lootRadius
        && !(clanReservations.get(agent.team) ?? []).some(claim => claim.resource === entity.classname)
        && missing.some(need => need.ClassName === entity.classname));
      if (material) actions.set('gather_clan_hq_material', { action: 'pickup', text: material.classname,
        resourcePosition: { x: material.x, z: material.z } });
      const attempt = ledger?.siteAttempt ?? 0;
      if (canPlace && attempt < 24 && !missing.length && Date.now() >= (agent.nextHeadquartersAt ?? 0)) {
        const angle = (attempt % 8) * Math.PI / 4;
        const radius = 4 + (Math.floor(attempt / 8) % 3) * 8;
        const site = { x: crew.home.x + Math.cos(angle) * radius, y: 0, z: crew.home.z + Math.sin(angle) * radius };
        const isNear = distance({ x: npc.pos_x, z: npc.pos_z }, site) <= 4;
        if (isNear) actions.set('place_clan_hq', { action: 'sgc_place_bs_hq', ...site });
        else {
          const approach = { ...site, x: site.x - Math.cos(angle) * 2.5, z: site.z - Math.sin(angle) * 2.5 };
          const waypoint = constructionRouteWaypoint({ x: npc.pos_x, z: npc.pos_z }, approach,
            agent.waypointAvoidance, Date.now());
          if (waypoint) actions.set('approach_clan_site', { action: 'move_to', ...waypoint });
        }
      }
    }
    if (stage === 'frames' && foundationCost.length && !ledger?.layout?.foundationBlocked
      && inventory.some(held => held.classname === 'BSBB_Blueprint' && held.health > 0)) {
      const site = settlementFoundationSite(headquarters, progress.frames, crew.home, ledger?.siteAttempt ?? 0, ledger?.layout);
      const mode = foundationCount ? 'snap' : 'outdoor';
      const position = { x: npc.pos_x, y: npc.pos_y, z: npc.pos_z };
      const work = bsSiteWork(inventory, nearby, position, site, foundationCount, foundationCost, ledger?.freeBuild);
      const missing = work.needed;
      buildNeed = missing.map(material => material.ClassName);
      const material = nearby.find(entity => entity.kind === 'item' && entity.distance <= lootRadius
        && missing.some(need => need.ClassName === entity.classname));
      if (material) actions.set('gather_foundation_material', { action: 'pickup', text: material.classname });
      if (work.haul && canPlace) {
        if (Date.now() >= (agent.nextFloorSupplyAt ?? 0)) {
          if (work.near) actions.set('stage_foundation_supply', {
            action: 'sgc_stage_bs_foundation_supply', ...site, text: work.haul.classname, target: mode,
          });
          else actions.set('approach_foundation_supply', work.approach);
        }
      } else if (site && canPlace && !missing.length && Date.now() >= (agent.nextFoundationAt ?? 0)) {
        if (work.stock ? work.near : distance(position, site) <= 4) {
          actions.set('place_clan_foundation', { action: 'sgc_place_bs_foundation', ...site, text: mode,
            ...(work.stock && { target: 'clan_supply' }) });
        } else if (work.stock) {
          actions.set('approach_foundation_supply', work.approach);
        } else {
          actions.set('approach_foundation', { action: 'move_to', ...site, x: site.x + 2.5 });
        }
      }
    }
    if (stage === 'floors' && floorCost.length) {
      const site = unfinishedFloor(ledger);
      const position = { x: npc.pos_x, y: npc.pos_y, z: npc.pos_z };
      const work = bsSiteWork(inventory, nearby, position, site, floorCount, floorCost, ledger?.freeBuild);
      const missing = work.needed.map(material => material.ClassName);
      if (!inventory.some(held => held.classname === 'Hammer' && held.health > 0)) missing.push('Hammer');
      buildNeed = missing;
      const material = nearby.find(entity => entity.kind === 'item' && entity.distance <= lootRadius
        && missing.includes(entity.classname));
      if (material) actions.set('gather_floor_material', { action: 'pickup', text: material.classname });
      if (work.haul && canPlace) {
        if (Date.now() >= (agent.nextFloorSupplyAt ?? 0)) {
          if (work.near) actions.set('stage_floor_supply', {
            action: 'sgc_stage_bs_floor_supply', x: site.x, y: 0, z: site.z, text: work.haul.classname,
          });
          else actions.set('approach_floor_supply', work.approach);
        }
      } else if (site && canPlace && !missing.length && Date.now() >= (agent.nextFloorAt ?? 0)) {
        const floorSite = { x: site.x, y: 0, z: site.z };
        if (work.near) {
          actions.set('finish_clan_floor', { action: 'sgc_finish_bs_floor', ...floorSite, ...(work.stock && { target: 'clan_supply' }) });
        } else if (work.stock) {
          actions.set('approach_floor_supply', work.approach);
        } else {
          actions.set('approach_floor', work.approach);
        }
      }
    }
    if (entryStep || ['wallFrames', 'walls', 'windowFrames', 'windows'].includes(stage)) {
      const wall = stage === 'wallFrames' || stage === 'walls';
      const frameStage = stage === 'wallFrames' || stage === 'windowFrames';
      const target = entryStep ? settlementAdditionalTarget(ledger?.layout, progress, stage)
        : settlementWallTarget(ledger?.layout, progress, stage);
      const host = target?.host;
      const cost = settlementCosts[stage];
      const pieceType = entryStep?.classname ?? { wallFrames: 'BSBB_WALL4_FR', walls: 'BSBB_WALL4_PLK',
        windowFrames: 'BSBB_WALLWIN_FR', windows: 'BSBB_WALLWIN_PLK' }[stage];
      const requiredTool = settlementTools[stage];
      if (host && cost.length && inventory.some(held => held.classname === requiredTool && held.health > 0)) {
        const site = { x: host.x, y: host.nativePose?.y ?? 0, z: host.z };
        const position = { x: npc.pos_x, y: npc.pos_y, z: npc.pos_z };
        const edge = target.approachEdge ?? target.edge;
        const approach = edge ? exteriorWorkWaypoint(edge, site, agent.waypointAvoidance, Date.now()) : site;
        const outside = !edge || (position.x - edge.x) * edge.outward.x + (position.z - edge.z) * edge.outward.z > 0.2;
        const approachAction = approach && { action: 'move_to', ...approach,
          ...(edge && distance(position, approach) <= 20 && { text: 'sgc_floor_supply_approach' }) };
        const supplyRadius = ledger?.freeBuild ? floorSupplyRadius : 0;
        const work = planSiteSupply(cost, inventory, nearby, site, position, supplyRadius);
        const missing = work.needed.map(material => material.ClassName);
        buildNeed = missing;
        const material = nearby.find(entity => entity.kind === 'item' && entity.distance <= lootRadius
          && buildNeed.includes(entity.classname));
        if (material) actions.set(wall || entryStep ? 'gather_wall_material' : 'gather_window_material',
          { action: 'pickup', text: material.classname });
        if (work.haul && supplyRadius > 0 && canPlace && Date.now() >= (agent.nextFloorSupplyAt ?? 0)) {
          if (outside && distance(position, site) <= 3) {
            actions.set('stage_wall_supply', { action: 'sgc_stage_bs_wall_supply', ...site,
              text: work.haul.classname, target: pieceType });
          } else if (approachAction) {
            actions.set('approach_wall_supply', approachAction);
          }
        }
        if (canPlace && !missing.length && (!supplyRadius || !work.haul)) {
          const placeGoal = entryStep?.goal ?? (frameStage ? (wall ? 'place_clan_wall' : 'place_clan_window')
            : (wall ? 'finish_clan_wall' : 'finish_clan_window'));
          const approachGoal = entryStep?.approach ?? (frameStage ? (wall ? 'approach_wall' : 'approach_window')
            : (wall ? 'approach_wall_finish' : 'approach_window_finish'));
          const action = frameStage ? (wall ? 'sgc_place_bs_wall' : 'sgc_place_bs_window')
            : (wall ? 'sgc_finish_bs_wall' : 'sgc_finish_bs_window');
          if (outside && distance(position, site) <= 4 && Date.now() >= (agent.nextWallAt ?? 0)) {
            actions.set(placeGoal, { action: target.action ?? action, ...site, text: target.receiver,
              receiver: target.receiver, male: target.male,
              ...(target.edge && settlementAttachmentFields(target)),
              ...(ledger?.freeBuild && floorSupplyRadius > 0 && { target: 'clan_supply' }) });
          } else if (approachAction) {
            actions.set(approachGoal, approachAction);
          }
        }
      }
    }
    if (contributing && (buildNeed.includes('Paper') || buildNeed.includes('Nail'))) {
      const looseResource = [...actions.values()].find(action => action.action === 'pickup'
        && ['Paper', 'Nail'].includes(action.text))?.text;
      const route = chooseResourceBox(buildNeed, nearby, inventory, { y: npc.pos_y }, agent.failedLoot, {
        slot: agent.slot, onFoot: true, fighting: npc.fighting, bleeding: npc.bleeding,
        capabilities: resourceCapabilities, retryAt: agent.nextResourceBoxAt, looseResource,
      }, Date.now());
      if (route) actions.set(route.receiptOutput ? 'unpack_resource_box' : 'gather_resource_box', route);
    }
    const wantedTimber = ['WoodenLog', 'WoodenPlank'].find(resource => buildNeed.includes(resource));
    const timberCapabilities = ledger?.freeBuild && !resourceCapabilities.includes('nativeTreeHarvest')
      ? [...resourceCapabilities, 'nativeTreeHarvest'] : resourceCapabilities;
    const treeTools = ['WoodAxe', 'FirefighterAxe', 'Hatchet'];
    const hasTool = classes => inventory.some(item => classes.includes(item.classname) && item.health > 0);
    if (contributing && wantedTimber) {
      const looseResource = nearby.some(item => item.kind === 'item' && item.classname === wantedTimber
        && item.distance <= lootRadius && Math.abs(item.y - npc.pos_y) <= 1.2) ? wantedTimber : null;
      const pile = resourceCapabilities.includes('nativePlankPile') && nearby.find(item =>
        item.kind === 'item' && item.classname === 'PileOfWoodenPlanks' && item.resource_quantity >= 6
        && item.distance <= 18 && Math.abs(item.y - npc.pos_y) <= 1.2);
      const tree = timberCapabilities.includes('nativeTreeHarvest') && nearby.find(item =>
        item.kind === 'log_tree' && item.resource_quantity > 0 && item.distance <= 18
        && Math.abs(item.y - npc.pos_y) <= 1.2);
      const sources = { reachablePlankPile: pile, reachableLogTree: tree };
      const observed = [];
      if (pile?.distance <= 2.0) observed.push('reachablePlankPile');
      if (tree?.distance <= 1.3) observed.push('reachableLogTree');
      const route = chooseLocalRecipeStep(wantedTimber, nearby, inventory, { y: npc.pos_y }, agent.failedLoot, {
        slot: agent.slot, onFoot: true, fighting: npc.fighting, bleeding: npc.bleeding,
        capabilities: timberCapabilities, recipeCooldowns: agent.recipeRetryAt, looseResource,
        observed, sources,
      }, Date.now());
      if (route) actions.set(route.action === 'pickup' ? 'gather_recipe_input' : 'produce_build_material', route);
      const needsLog = wantedTimber === 'WoodenLog'
        || !inventory.some(item => item.classname === 'WoodenLog' && item.quantity >= 1 && item.health > 0);
      let source;
      if (wantedTimber === 'WoodenPlank' && pile && pile.distance > 2.0 && hasTool(['Hacksaw', 'HandSaw'])) source = pile;
      if (!source && tree && tree.distance > 1.3 && needsLog && hasTool(treeTools)) source = tree;
      if (!route && !looseResource && source && !npc.bleeding && Date.now() >= (agent.nextTimberApproachAt ?? 0)) {
        const horizontal = Math.hypot(npc.pos_x - source.x, npc.pos_z - source.z);
        if (horizontal > 0.75) {
          const fraction = 0.9 / horizontal;
          actions.set('approach_timber_source', { action: 'move_to', text: 'sgc_timber_approach',
            x: source.x + (npc.pos_x - source.x) * fraction, y: 0, z: source.z + (npc.pos_z - source.z) * fraction });
        }
      }
    }
    if (dressing) actions.set('stock_dressing', { action: 'pickup', text: dressing.classname });
    else if (stockRagRecipe) actions.set('stock_dressing', stockRagRecipe.action);
    if (airdrop) actions.set('loot_airdrop', { action: 'loot_container', text: 'sgc_landed_airdrop' });
    if (upgrade) actions.set('wear_upgrade', { action: 'wear', text: upgrade.classname });
    if (!upgrade && clothes) actions.set('gather_clothing', {
      action: clothes.distance <= 2 ? 'wear' : 'pickup', text: clothes.classname,
    });
    const pickups = {
      gather_mission_supply: missionSupply, gather_supply: drink || item || emergencyFruit,
      gather_weapon: weapon, gather_ammo: ammo, gather_clothing: clothes,
    };
    for (const goal of new Set([...agent.personality.preferences, ...Object.keys(pickups)])) {
      if (!pickups[goal] || actions.has(goal)) continue;
      const action = { gather_weapon: 'sgc_pickup_firearm', gather_ammo: 'sgc_pickup_ammunition' }[goal] ?? 'pickup';
      actions.set(goal, { action, text: pickups[goal].classname, target: goal === 'gather_weapon' && complement ? 'reserve' : '' });
    }
    if (campMaterial) actions.set('gather_camp_material', { action: 'pickup', text: campMaterial.classname });
    if (Date.now() >= (agent.nextConversationAt ?? 0)) {
      const peer = nearby.find(entity => entity.distance <= 7 && roster.some(other => other !== agent && other.name === entity.name));
      if (peer) actions.set('greet_survivor', { action: 'sgc_social_greet', target: roster.find(other => other.name === peer.name).slot });
    }
    const origin = { x: npc.pos_x, z: npc.pos_z };
    const timberToolNeeds = contributing && wantedTimber && timberCapabilities.includes('nativeTreeHarvest') && !hasTool(treeTools)
      ? treeTools.filter(tool => nominalLoot.get(tool) > 0) : [];
    const searchNeed = survival ? [] : expeditionResources([...buildNeed, ...timberToolNeeds], nominalLoot, timberCapabilities, inventory);
    if (searchNeed.length && Date.now() >= (agent.nextConstructionSearchAt ?? 0)
      && !(agent.goalPlan?.status === 'abandoned' && Date.now() < agent.goalPlan.retryAfter)) {
      agent.constructionSearch = materialExpedition(agent.constructionSearch, searchNeed);
      const now = Date.now();
      const sharedWarnings = shareExpeditionRoutes ? sharedExpeditionRouteWarnings(roster, agent.team, now) : undefined;
      const step = nextExpeditionStep(agent.constructionSearch, origin, explorationSites, lootBuildings,
        now, agent.waypointAvoidance, learnExpeditionRoutes ? agent.expeditionRoutes : undefined, sharedWarnings);
      if (step) actions.set('seek_base_material', { action: 'move_to', ...step });
    }
    const hour = Number(snapshot.world?.time?.split(':')[0]);
    const isNight = hour < 6 || hour >= 20;
    const preferredHours = (agent.personality.schedule === 'night') === isNight;
    const explorationRange = 55 + skills.exploration * 8 + agent.personality.riskTolerance * 3;
    const range = preferredHours ? explorationRange : explorationRange * 0.65;
    const navigationNow = Date.now();
    const patrol = fieldRoute(agent, origin, range, navigationNow);
    const destination = patrol?.site;
    if (navigationNow >= (agent.nextBuildingAt ?? 0)) {
      const building = lootBuildings.flatMap(site => {
        if (site === agent.lastBuilding) return [];
        const separation = distance(origin, site);
        if (separation < 12 || separation > 85
          || (destination && distance(destination, site) >= distance(destination, origin) + 20)) return [];
        const approach = routeLeg(origin, site, separation - 6);
        return waypointAvailable(agent.waypointAvoidance, origin, approach, navigationNow)
          ? [{ site, separation, approach }] : [];
      }).sort((a, b) => a.separation - b.separation)[0];
      if (building) {
        actions.set('search_building', { action: 'move_to', ...building.approach });
        agent.candidateBuilding = building.site;
      }
    }
    if (patrol) actions.set('patrol', { action: 'move_to', ...patrol.waypoint });
  }
  const buildGoals = ['draw_blueprint', 'gather_blueprint_paper', 'place_clan_hq', 'approach_clan_site',
    'place_clan_foundation', 'approach_foundation', 'stage_foundation_supply', 'approach_foundation_supply',
    'finish_clan_floor', 'approach_floor', 'stage_floor_supply', 'approach_floor_supply',
    'place_clan_wall', 'approach_wall', 'finish_clan_wall', 'approach_wall_finish', 'stage_wall_supply', 'approach_wall_supply',
    ...entryGoals,
    'place_clan_window', 'approach_window', 'finish_clan_window', 'approach_window_finish',
    'gather_clan_hq_material', 'gather_foundation_material', 'gather_floor_material', 'gather_wall_material',
    'gather_window_material',
    'deliver_clan_material', 'approach_clan_handoff', 'unpack_resource_box', 'gather_resource_box',
    'produce_build_material', 'gather_recipe_input', 'approach_timber_source', 'seek_base_material'];
  const urgent = survivalGoal(survival, actions);
  const interruption = survival?.need ?? urgent;
  if (!interruption && materialHandoffOpen(delivery, Date.now())
    && (delivery.offer.from === agent.slot || delivery.offer.to === agent.slot)) return;
  const rendezvous = clanDeliveryEnabled && activeHandoffApproach(ledger, Date.now());
  if (!interruption && rendezvous?.to === agent.slot && rendezvous.recipientCommand === command.id) return;
  const stockDressing = !interruption && actions.has('stock_dressing');
  const proposal = !interruption && !stockDressing && await offerHandoff(agent, entry, ledger, true);
  if (proposal?.approach) actions.set('approach_clan_handoff', proposal.approach);
  else if (proposal) actions.set('deliver_clan_material', {
    action: 'sgc_transfer_clan_material', text: proposal.offer.resource, target: proposal.offer.to,
  });
  const oldGoalState = JSON.stringify(agent.goalPlan ?? null);
  if (crew) {
    const supported = Boolean((ledger?.freeBuild || headquartersCost.length) && foundationCost.length && floorCost.length
      && (!stage || stage === 'enclosure' || settlementCosts[stage]?.length));
    agent.goalPlan = updateGoalPlan(agent.goalPlan, { projectId: agent.team + ':settlement', stage,
      missing: buildNeed, supported, interruption: interruption ? 'Survival took priority: ' + interruption
        : stage === 'enclosure' ? 'Remaining enclosure work awaits verified construction steps.' : null },
    agent.personality.identity, Date.now());
    if (agent.goalPlan?.status === 'abandoned') {
      for (const buildGoal of buildGoals) actions.delete(buildGoal);
    }
    const blocked = agent.goalPlan?.blockedStep;
    const planned = blocked && actions.get(blocked.goal);
    if (planned && blocked.until > Date.now() && planned.x === blocked.x && planned.z === blocked.z) {
      actions.delete(blocked.goal);
    }
    if (oldGoalState !== JSON.stringify(agent.goalPlan)) {
      await rememberSupply(agent, null, null, npc, null);
      console.log(JSON.stringify({ event: 'goal_state', slot: agent.slot, at: Date.now(), plan: agent.goalPlan }));
    }
  }
  const collectOutput = !npc.bleeding && !interruption
    && recipeOutputPickup(command, nearby, { y: npc.pos_y }, agent.failedLoot, Date.now());
  if (collectOutput) actions.set('collect_recipe_output', collectOutput);
  if (!actions.size || (survival && !urgent)) {
    agent.modelConsultation = null;
    agent.nextDecision = Date.now() + 5000;
    return;
  }
  let goal = urgent ?? (collectOutput ? 'collect_recipe_output' : stockDressing ? 'stock_dressing' : actions.keys().next().value);
  const canBuild = Object.keys(constructionWork).some(candidate => actions.has(candidate));
  const committedBuilder = blueprint && agent.goalPlan?.status === 'active' && !npc.bleeding && npc.health > 50
    && Date.now() >= (agent.nextProjectWorkAt ?? 0);
  if (!interruption && !stockDressing && goal !== 'collect_recipe_output' && (canBuild || committedBuilder || agent.campBuilder
    || (agent.personality.identity.ratings.build * 14 + agent.personality.identity.traits.loyalty / 3 >= 65))) {
    goal = buildGoals.find(candidate => actions.has(candidate)) ?? goal;
  }
  if (!interruption && !canBuild && goal !== 'collect_recipe_output' && proposal?.assignedDelivery) {
    const deliveryGoal = proposal.approach ? 'approach_clan_handoff' : 'deliver_clan_material';
    if (actions.has(deliveryGoal)) goal = deliveryGoal;
  }
  let source = 'rules';
  let reasoning;
  const now = Date.now();
  const learningContext = {
    slot: agent.slot,
    identityKey: experientialIdentityKey(agent, npc),
    workflowKey: experientialWorkflowKey(agent, agent.pending, null),
    now,
  };
  let learningOptions = [];
  if (!interruption && ![...buildGoals, 'collect_recipe_output', 'stock_dressing', 'wear_upgrade', 'gather_clothing'].includes(goal)) {
    const clanDemand = {
      construction: crew && ledger && stage && stage !== 'enclosure' && !ledger.pendingPlacement ? 1 : 0,
      resource: crew && buildNeed.length ? Math.min(3, buildNeed.length) : 0,
      navigation: buildNeed.length && actions.has('seek_base_material') ? 1 : 0,
      cooperation: Math.min(3, (clanReservations.get(agent.team) ?? []).length
        + Number(Boolean(proposal?.assignedDelivery))),
      social: actions.has('greet_survivor') ? 1 : 0,
    };
    const peerMemories = activeMembers.filter(peer => peer.slot !== agent.slot && peer.team === agent.team)
      .map(peer => ({ slot: peer.slot, identityKey: peer.lastObservedIdentityKey,
        memory: peer.experientialMemory, observedAt: peer.lastObservedAliveAt }));
    const options = rankGoals(actions.keys(), agent.personality.identity, agent.experientialMemory, clanDemand, peerMemories,
      learningContext)
      .slice(0, 1 + agent.personality.identity.ratings.strategy);
    learningOptions = options;
    goal = options[0];
    const lastFind = agent.lastFind?.detail;
    const marketLead = market ? { item: need, trader: market.id, distance: market.distance } : undefined;
    const modelKey = modelDecisionKey(options, lastFind, marketLead);
    const pending = agent.modelConsultation;
    if (pending?.key === modelKey && pending.commandId === command.id && now < pending.expiresAt) {
      if (!pending.result) return;
      reasoning = pending.result;
      if (options.includes(reasoning.goal)) {
        goal = reasoning.goal;
        source = 'qwen';
      }
      agent.modelConsultation = null;
    } else {
      agent.modelConsultation = null;
      const consult = shouldConsultModel(options, agent.lastModelDecision, modelKey, now);
      if (!consult && options.length > 1) telemetryEvents.push({ event: 'model_repeated_input', at: now });
      if (reasoner && consult && !reasoner.available()) {
        agent.lastModelDecision = { key: modelKey, retryAt: now + 15000 };
        reasoning = { backend: 'rules', reason: 'backends_unavailable' };
        traceDecision({ event: 'model_fallback', slot: agent.slot, ...reasoning, at: now });
      } else if (reasoner && consult) {
        agent.lastModelDecision = { key: modelKey, retryAt: now + 60000 };
        const decision = { key: modelKey, commandId: command.id, expiresAt: now + 18000 };
        agent.modelConsultation = decision;
        const priority = options.some(option => /^(greet_|loot_airdrop|gather_mission|return_)/.test(option)) ? 'strategic' : 'routine';
        const context = JSON.stringify({ personality: agent.personality.identity,
          lastFind: lastFind?.slice(0, 140), marketLead, energy: Math.round(npc.energy), water: Math.round(npc.water) });
        void reasoner.decide({ slot: agent.slot, priority, options, context }).then(result => { decision.result = result; });
        return;
      }
    }
  } else {
    agent.modelConsultation = null;
  }

  const current = await readSlot(agent.slot);
  if (agent.observedReceipt && (!decisionReceiptEligible(current)
    || current.snapshot.command.id !== commandId)) dropObservedReceipt(agent);
  if (!freshAlive(current) || current.snapshot.npc.fighting || current.snapshot.command.status === 'running'
    || current.snapshot.command.id !== command.id || current.snapshot.command.action !== latestCommand.action
    || current.snapshot.command.status !== latestCommand.status) return;
  const currentNpc = current.snapshot.npc;
  if (currentNpc.unconscious || currentNpc.in_vehicle || Boolean(currentNpc.bleeding) !== Boolean(npc.bleeding)) return;
  if (currentNpc.bleeding && goal !== 'leave_raid_site' && hasUsableDressing(current.snapshot.inventory)) return;
  if (!interruption && provisionNeed(current.snapshot.npc)) return;
  if (goal === 'stock_dressing' && hasUsableDressing(current.snapshot.inventory)) return;
  const dressingRecipe = goal === 'craft_dressing' ? survival : goal === 'stock_dressing' && stockRagRecipe;
  if (dressingRecipe && spareRagRecipe(currentNpc, current.snapshot.inventory, Date.now(), agent.survivalRetries)?.key
    !== dressingRecipe.key) return;
  const { searchKey, resourcePosition, receiptOutput, resource: acquiredResource, ...action } = actions.get(goal);
  if (constructionWork[goal] && await assignBuilder(agent, goal, action) !== agent.slot) {
    agent.nextDecision = Date.now() + 5000;
    return;
  }
  const pickupId = 'sgc-world-' + randomUUID();
  if (goal === 'gather_clan_hq_material') {
    const previous = clanReservations.get(agent.team) ?? [];
    const members = roster.filter(member => member.team === agent.team);
    if (Number.isFinite(resourcePosition?.x) && Number.isFinite(resourcePosition?.z)) {
      const observations = await Promise.all(members.map(async member => {
        const entry = await readSlot(member.slot);
        if (!freshAlive(entry) || entry.snapshot.command.status === 'running' || entry.snapshot.npc.in_vehicle
          || entry.snapshot.npc.unconscious || Date.now() < member.nextDecision
          || Date.now() < (member.failedLoot?.get(action.text) ?? 0)) return null;
        const { npc, inventory, nearby } = entry.snapshot;
        if (npc.energy < 1800 || npc.water < 1800
          || !inventory.some(item => item.classname === 'BSBB_Blueprint' && item.health > 0)
          || !missingMaterials(headquartersCost, inventory).some(item => item.ClassName === action.text)
          || !nearby.some(item => item.kind === 'item' && item.classname === action.text
            && item.distance <= 9 + member.personality.skills.scavenging * 2
            && distance(item, resourcePosition) < 1)) return null;
        return { slot: member.slot, live: true, fighting: npc.fighting, bleeding: npc.bleeding,
          position: { x: npc.pos_x, z: npc.pos_z }, profile: member.personality.identity };
      }));
      const eligible = observations.filter(Boolean);
      const offer = chooseSettlementWorker(eligible, { kind: 'gather', position: resourcePosition,
        eligibleSlots: eligible.map(member => member.slot) }, null, Date.now());
      if (offer?.slot !== agent.slot) {
        agent.nextDecision = Date.now() + 5000;
        return;
      }
    }
    const project = { members: members.map(member => member.slot),
      missing: { [action.text]: 1 }, reservations: previous };
    const result = reserveMaterial(project, { slot: agent.slot, resource: action.text, quantity: 1,
      expiresAt: Date.now() + 90000, commandId: pickupId }, Date.now());
    if (!result.reservations.some(claim => claim.commandId === pickupId)) return;
    await saveClanReservations(agent.team, result.reservations);
  }
  const pending = { id: pickupId, goal, site: action, searchKey, building: agent.candidateBuilding,
    survivalKey: dressingRecipe ? dressingRecipe.key : goal === survival?.goal ? survival.key : undefined };
  if (action.action === 'move_to') {
    pending.routeOrigin = { x: currentNpc.pos_x, z: currentNpc.pos_z };
  }
  const reusedSkill = !interruption && source === 'rules' && learningOptions[0] === goal
    ? skillForGoal(agent.experientialMemory, null, goal, learningContext) : null;
  if (reusedSkill) pending.skillReuseKey = reusedSkill.key;
  if (receiptOutput) {
    const { npc: actor, inventory: owned } = current.snapshot;
    const stillNeeded = acquiredResource === 'Nail'
      ? missingMaterials(settlementCosts[stage] ?? [], owned).some(item => item.ClassName === 'Nail')
      : !owned.some(item => ['BSBB_Blueprint', 'Paper'].includes(item.classname) && item.health > 0);
    if (actor.bleeding || actor.unconscious || actor.in_vehicle
      || !owned.some(item => item.classname === action.text && item.health > 0)
      || !stillNeeded) return;
    agent.nextResourceBoxAt = Date.now() + 180000;
    pending.resourceProof = {
      box: action.text, output: receiptOutput,
      before: resourceBoxObservation(agent.slot, current.snapshot, action.text, receiptOutput.classname),
    };
  }
  if (goal === 'produce_build_material') {
    agent.recipeRetryAt ??= new Map();
    agent.recipeRetryAt.set(action.action, Date.now() + 120000);
  }
  if (goal === 'approach_timber_source') agent.nextTimberApproachAt = Date.now() + 90000;
  if (receiptOutput || dressingRecipe || ['produce_build_material', 'approach_timber_source'].includes(goal)
    || pending.skillReuseKey) {
    await rememberSupply(agent, null, null, npc, null, pending);
  }
  const kind = constructionSteps[goal];
  const isDelivery = goal === 'deliver_clan_material';
  const isDeliveryApproach = goal === 'approach_clan_handoff';
  const dispatchLedger = constructionLedgers.get(agent.team);
  if (kind) {
    const expectedMaterials = dispatchLedger?.freeBuild || (kind !== 'floor' && resourceCapabilities.includes('nativeConstructionCostEvidence'))
      ? constructionWork[goal].cost : undefined;
    const next = reserveConstructionStep(dispatchLedger, {
      id: pickupId, slot: agent.slot, goal, step: { ...action, kind }, at: Date.now(), expectedMaterials,
    });
    if (!next || next === dispatchLedger) return;
    await savePlannerJson(constructionPath(agent.team), next);
    constructionLedgers.set(agent.team, next);
  }
  if (isDelivery || isDeliveryApproach) {
    const verifiedOffer = await offerHandoff(agent, current, dispatchLedger, isDeliveryApproach);
    if (!verifiedOffer || verifiedOffer.offer.to !== proposal.offer.to || verifiedOffer.offer.resource !== proposal.offer.resource
      || verifiedOffer.offer.quantity !== proposal.offer.quantity || Boolean(verifiedOffer.approach) !== isDeliveryApproach) return;
    const now = Date.now();
    const next = isDeliveryApproach ? reserveHandoffApproach(dispatchLedger, {
      ...verifiedOffer.offer, id: pickupId, recipientCommand: verifiedOffer.recipientCommand, site: verifiedOffer.approach,
    }, now) : reserveMaterialHandoff(dispatchLedger, { ...verifiedOffer, id: pickupId, at: now });
    if (!next || next === dispatchLedger) return;
    if (isDeliveryApproach) Object.assign(action, verifiedOffer.approach);
    await savePlannerJson(constructionPath(agent.team), next);
    constructionLedgers.set(agent.team, next);
  }
  let id;
  try {
    id = await issue(agent.slot, action, pickupId);
  } catch (error) {
    if ((kind || isDelivery || isDeliveryApproach) && error.code === 'EEXIST') {
      await savePlannerJson(constructionPath(agent.team), dispatchLedger);
      constructionLedgers.set(agent.team, dispatchLedger);
    }
    throw error;
  }
  if (agent.observedReceipt) {
    const latency = performance.now() - agent.observedReceipt.at;
    const bucket = receiptLatencyBoundsMs.findIndex(upperBound => latency <= upperBound);
    receiptWork.buckets[bucket < 0 ? receiptLatencyBoundsMs.length : bucket] += 1;
    receiptWork.count += 1;
    receiptWork.totalMs += latency;
    receiptWork.maxMs = Math.max(receiptWork.maxMs, latency);
    agent.observedReceipt = null;
  }
  agent.pending = pending;
  if (isDeliveryApproach) agent.nextHandoffApproachAt = Date.now() + 120000;
  if (committedBuilder && buildGoals.includes(goal)) {
    agent.nextProjectWorkAt = Date.now() + projectWorkInterval(agent.personality.identity);
  }
  if (goal === 'seek_base_material') {
    agent.nextConstructionSearchAt = Date.now() + 30000;
    await rememberSupply(agent, null, null, npc, null, agent.pending);
  }
  if (goal === 'search_building') agent.nextBuildingAt = Date.now() + 90000;
  if (goal === 'loot_airdrop') agent.nextAirdropAt = Date.now() + (7 - skills.events) * 30000;
  if (goal === 'draw_blueprint' || goal === 'gather_blueprint_paper') agent.nextBlueprintAt = Date.now() + 45000;
  if (goal === 'place_clan_hq') agent.nextHeadquartersAt = Date.now() + 60000;
  if (goal === 'place_clan_foundation') agent.nextFoundationAt = Date.now() + 60000;
  if (goal === 'finish_clan_floor') agent.nextFloorAt = Date.now() + 60000;
  if (['place_clan_wall', 'finish_clan_wall', 'place_clan_window', 'finish_clan_window'].includes(goal) || entryStep?.goal === goal) {
    agent.nextWallAt = Date.now() + 60000;
  }
  if (['stage_floor_supply', 'approach_floor_supply', 'stage_foundation_supply', 'approach_foundation_supply',
    'stage_wall_supply', 'approach_wall_supply'].includes(goal)) {
    agent.nextFloorSupplyAt = Date.now() + 8000;
  }
  if (goal === 'raid_bs_entry') agent.nextRaidAt = Date.now() + (8 - skills.combat) * 45000;
  if (goal === 'greet_survivor') agent.nextConversationAt = Date.now() + 120000;
  if (goal === 'reload_weapon') agent.nextReloadAt = Date.now() + 60000;
  if (goal === 'recover_cartridges') agent.nextUnloadAt = Date.now() + 45000;
  if (goal === 'leave_raid_site') agent.raidRetreat = null;
  agent.nextDecision = Date.now() + (19 - skills.planning) * 1000;
  const decision = {
    id, goal, source, at: Date.now(), missing: buildNeed, action: action.action, reasoning,
    expedition: agent.constructionSearch?.site ? {
      objective: agent.constructionSearch.objective, site: agent.constructionSearch.site,
      pausedForSurvival: Boolean(interruption),
    } : null,
    goalPlan: agent.goalPlan ?? null,
    rationale: interruption ? 'Immediate survival took priority.'
      : isDelivery ? 'A nearby clan member needs a material the survivor can spare.'
      : isDeliveryApproach ? 'The survivor is carrying a needed material to the clan builder.'
      : buildGoals.includes(goal) ? (buildNeed.length ? 'The next construction step requires ' + buildNeed.join(', ') + '.' : 'The next eligible step advances the settlement.')
        : source === 'qwen' ? 'Qwen selected an eligible action from the server planner.'
          : 'The planner selected an available action from the current observation.',
  };
  const decisionFile = resolve(bridge, 'sgc_decision_' + agent.slot + '.json');
  await savePlannerJson(decisionFile, decision);
  traceDecision({ event: 'action', slot: agent.slot, id, at: decision.at, goal, source,
    missing: buildNeed.length ? buildNeed : undefined });
}

const deaths = new Map();
const respawnAnchors = [
  { slot: 'viktor', name: 'Viktor', home: { x: 3880.17, y: 0, z: 6791.46 } },
  { slot: 'birgit', name: 'Birgit', home: { x: 5136.6, y: 0, z: 8005.25 } },
  { slot: 'hanna', name: 'Hanna', home: { x: 3883.07, y: 0, z: 6787.07 } },
];
const expeditionAnchors = respawnAnchors.map((agent, index) => ({
  ...agent,
  team: 'camp',
  nextDecision: 0,
  personality: { ...profiles[[3, 0, 1][index]], ...individualProfiles['sgcworld0' + (index + 1)], identity: agentProfile(agent.slot) },
}));
function savePath(slot) {
  return resolve(server, 'mpmissions/empty.deerisle/storage_1/expansion/ai/SGC_' + slot, 'group.bin');
}

async function persistentPathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function restoreAttemptMarked(slot) {
  return persistentPathExists(resolve(bridge, 'sgc-restore-attempted_' + slot + '.txt'));
}

async function restoreSavedAnchor(agent, entry, epoch) {
  const state = rosterState(entry, epoch);
  if (state === 'current' && entry.snapshot.npc.spawned && freshAlive(entry)) return 'admitted';
  const hold = rosterRecoveryHold(entry, state);
  if (hold === 'recorded_death_review') {
    if (await replaceRecordedDeath(agent, entry, epoch)) return 'admitted';
  }
  if (hold) return hold;
  if (await restoreAttemptMarked(agent.slot)) return 'restore_review_required';
  const archive = await stat(savePath(agent.slot)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!archive) return await persistentPathExists(dirname(savePath(agent.slot))) ? 'archive_unusable' : 'archive_missing';
  if (!archive.isFile() || archive.size <= 0) return 'archive_unusable';
  const id = await issue(agent.slot, { action: 'sgc_restore_survivor' });
  await waitForSpawn(agent, id, epoch);
  return 'admitted';
}

function rosterCommand(agent, action, position = agent.home) {
  const { x, y, z } = position;
  return { action, x, y, z, text: agent.name, faction: agent.faction ?? 'civilian', target: agent.team ?? 'camp', count: agent.personality?.skills.combat ?? 0 };
}

async function spawnFromExpansion(agent, serverEpoch, replacing = false) {
  for (let attempt = 0; attempt < Math.min(4, spawnPoints.length); attempt += 1) {
    const entry = await readSlot(agent.slot);
    const state = rosterState(entry, serverEpoch);
    const lifecycle = state === 'current' ? observedSurvivorLifecycle(entry.snapshot.npc, true) : null;
    const eligible = replacing ? lifecycle === 'engine_reported_dead' : state === 'missing'
      || (lifecycle === 'unspawned' && !rosterRecoveryHold(entry, state));
    if (!eligible) return false;
    if (await persistentPathExists(dirname(savePath(agent.slot))) || await restoreAttemptMarked(agent.slot)) return false;
    const point = nextSpawnPoint();
    const id = await issue(agent.slot, rosterCommand(agent, 'spawn', point));
    try {
      await waitForSpawn(agent, id, serverEpoch);
      console.log(JSON.stringify({ event: 'expansion_spawn', slot: agent.slot, location: point.location, x: point.x, z: point.z }));
      return true;
    } catch (error) {
      if (!/No clear supported spawn within 24 m/.test(error.message)) throw error;
    }
  }
  throw new Error('No clear configured Expansion spawn for ' + agent.slot);
}

async function respawnIfDead(agent, serverEpoch) {
  const entry = await readSlot(agent.slot);
  if (!deathReplacementDue(agent.slot, entry, { epoch: serverEpoch, session: serverSession }, deaths)) return;
  if (await spawnFromExpansion(agent, serverEpoch, true)) console.log(JSON.stringify({ event: 'respawn', slot: agent.slot }));
}

async function replaceRecordedDeath(agent, entry, serverEpoch) {
  if (!deathReplacementDue(agent.slot, entry, { epoch: serverEpoch, session: serverSession }, deaths)) return false;
  const npc = entry?.snapshot?.npc;
  if (!npc || !npc.spawned || (npc.alive !== false && npc.alive !== 0) || npc.health !== 0) return false;
  if (!await spawnFromExpansion(agent, serverEpoch, true)) return false;
  console.log(JSON.stringify({ event: 'replacement_respawn', slot: agent.slot }));
  return true;
}

function strategicMemoryPath(slot) {
  return resolve(bridge, 'sgc_world_memory_' + slot + '.json');
}

async function readStrategicMemory(file) {
  const started = performance.now();
  memoryWork.reads += 1;
  try {
    const memory = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!memory || typeof memory !== 'object' || Array.isArray(memory)) {
      throw new SyntaxError('Expected a strategic memory object.');
    }
    return memory;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    memoryWork.readFailures += 1;
    throw error;
  } finally {
    memoryWork.readWallMs += performance.now() - started;
  }
}

function experientialIdentityKey(agent, npc) {
  if (!agent.slot || !npc?.name || !npc?.classname) return null;
  return JSON.stringify([agent.slot, npc.name, npc.classname]);
}

function experientialWorkflowKey(agent, pending, domain) {
  const plan = agent.goalPlan;
  if (plan?.status === 'active' && plan.projectId && plan.stage) {
    return `plan:${plan.projectId}:${plan.stage}`;
  }
  const partnerSlot = pending?.site?.target ?? pending?.target;
  if (domain === 'cooperation' && typeof partnerSlot === 'string' && partnerSlot) {
    return `partner:${agent.team}:${partnerSlot}`;
  }
  const building = pending?.building ?? agent.lastBuilding ?? agent.candidateBuilding;
  if (Number.isFinite(building?.x) && Number.isFinite(building?.z)) {
    return `building:${building.x}:${building.z}`;
  }
  const site = pending?.site;
  if (domain === 'survival' && Number.isFinite(site?.x) && Number.isFinite(site?.z)) {
    return `survival-site:${site.x}:${site.z}`;
  }
  return null;
}

async function rememberSupply(agent, goal, detail, npc, receipt, pendingAction = null, previousMemory) {
  const file = strategicMemoryPath(agent.slot);
  const previous = previousMemory ?? (await readStrategicMemory(file)) ?? {};
  const skillPending = pendingAction ?? (receipt ? agent.pending : previous.pendingAction);
  const history = Array.isArray(previous.recent) ? previous.recent : [];
  const event = receipt && { id: receipt.id, status: receipt.status, goal, detail, x: npc.pos_x, z: npc.pos_z, at: Date.now() };
  const expeditionRoutes = learnExpeditionRoutes && receipt
    ? recordExpeditionRoute(previous.expeditionRoutes, previous.pendingAction, receipt, npc, event.at)
    : previous.expeditionRoutes;
  const unsupportedMemory = previous.experientialMemory != null && !supportsExperientialMemory(previous.experientialMemory);
  if (unsupportedMemory && !agent.warnedExperientialMemory) {
    console.error(JSON.stringify({ event: 'experiential_memory_unrecognized', slot: agent.slot }));
  }
  agent.warnedExperientialMemory = unsupportedMemory;
  let experientialMemory = unsupportedMemory ? emptyExperientialMemory() : normalizeExperientialMemory(previous.experientialMemory);
  if (receipt && !unsupportedMemory) {
    const domain = experientialDomainForGoal(goal);
    const action = receipt.action ?? skillPending?.site?.action ?? 'move_to';
    experientialMemory = recordExperience(experientialMemory, {
      receiptId: receipt.id,
      domain,
      key: goal,
      action,
      outcome: receipt.status,
      context: { team: agent.team, slot: agent.slot, name: npc.name, classname: npc.classname,
        partnerSlot: skillPending?.site?.target ?? skillPending?.target ?? null,
        identityKey: experientialIdentityKey(agent, npc),
        workflowKey: experientialWorkflowKey(agent, skillPending, domain) },
    }, event.at);
    if (skillPending?.skillReuseKey) {
      experientialMemory = recordSkillReuse(experientialMemory, skillPending.skillReuseKey,
        receipt.id, receipt.status, event.at);
    }
    if (receipt.status === 'done') {
      experientialMemory = discoverSkill(experientialMemory, receipt.id, event.at);
    }
  }
  await savePlannerJson(file, {
    ...previous,
    recent: event ? [...history.filter(entry => entry.id !== event.id).slice(-19), event] : history.slice(-20),
    headquarters: agent.headquarters, pendingAction, pendingExpedition: undefined, goalPlan: agent.goalPlan,
    foundationCount: agent.foundationCount, floorCount: agent.floorCount, constructionSearch: agent.constructionSearch,
    expeditionRoutes,
    experientialMemory: unsupportedMemory ? previous.experientialMemory : { ...previous.experientialMemory, ...experientialMemory },
    waypointAvoidance: agent.waypointAvoidance?.filter(point => point.until > Date.now()),
    nextResourceBoxAt: agent.nextResourceBoxAt,
    nextGroundRecipeAt: agent.nextGroundRecipeAt,
    nextPileApproachAt: agent.nextPileApproachAt,
  }, true);
  agent.experientialMemory = experientialMemory;
  if (learnExpeditionRoutes) agent.expeditionRoutes = expeditionRoutes;
  if (receipt?.status === 'done') {
    agent.lastFind = event;
    rememberTeamFind(agent, event);
  }
}

async function status(active) {
  const entries = await Promise.all([...anchors, ...active.map(agent => agent.slot)].map(readSlot));
  const alive = entries.filter(freshAlive).length;
  const expected = anchors.length + active.length;
  console.log(JSON.stringify({ event: 'population', alive, expected, target }));
  return alive;
}

async function bringOnline(serverEpoch, previouslyAdmitted) {
  const retained = new Set(previouslyAdmitted.map(agent => agent.slot));
  const outcomes = new Map(roster.map(agent => [agent.slot, 'deferred']));
  for (const agent of roster) {
    const saved = await readSlot(agent.slot);
    const state = rosterState(saved, serverEpoch);
    if (state !== 'previous' && !(state === 'current' && saved.snapshot.npc.spawned)) continue;
    const npc = saved.snapshot.npc;
    if (typeof npc.name === 'string' && npc.name.trim() && npc.name.length <= 64) agent.name = npc.name;
    if (typeof npc.sgc_team === 'string' && /^sgc-squad-[1-9]\d{0,2}$/.test(npc.sgc_team)) agent.team = npc.sgc_team;
    if (npc.sgc_faction === 'raiders' || npc.sgc_faction === 'civilian') agent.faction = npc.sgc_faction;
  }

  for (const team of new Set(roster.map(agent => agent.team))) {
    const saved = await readFile(reservationPath(team), 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    clanReservations.set(team, saved?.version === 1 && Array.isArray(saved.reservations) ? saved.reservations : []);
    const ledger = await readFile(constructionPath(team), 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return null;
      console.error(team + ' construction ledger unavailable: ' + error.message);
      return { version: null };
    });
    if (!ledger || (ledger.version === 1 && Array.isArray(ledger.completed))) {
      const savedLayout = ledger?.layout?.version === 1 && Array.isArray(ledger.layout.nodes) ? ledger.layout : null;
      const enclosure = savedLayout?.enclosure && starterBoxEnclosure(savedLayout);
      const project = { version: 1, projectId: team + ':settlement',
        members: roster.filter(agent => agent.team === team).map(agent => agent.slot), completed: ledger?.completed ?? [], freeBuild: bsFreeBuild,
        ...(savedLayout && { layout: enclosure ? { ...savedLayout, enclosure } : savedLayout }),
        pendingPlacement: ledger?.pendingPlacement ?? null, siteAttempt: ledger?.siteAttempt ?? 0,
        pendingHandoff: ledger?.pendingHandoff ?? null, handoffApproach: ledger?.handoffApproach ?? null,
        handoffs: ledger?.handoffs ?? [],
        handoffFailures: ledger?.handoffFailures ?? [],
        builderAssignment: ledger?.builderAssignment ?? null };
      if (!ledger) await savePlannerJson(constructionPath(team), project);
      constructionLedgers.set(team, project);
    } else {
      constructionLedgers.delete(team);
    }
  }
  const active = [];
  let probationCohorts = 0;
  for (let i = 0; i < roster.length; i += 5) {
    const cohort = roster.slice(i, i + 5);
    let admissionWork = false;
    const results = await Promise.allSettled(cohort.map(async agent => {
      let memory;
      try {
        memory = await readStrategicMemory(strategicMemoryPath(agent.slot));
      } catch {
        outcomes.set(agent.slot, 'strategic_memory_unreadable');
        return null;
      }
      agent.lastFind = memory?.recent?.findLast(entry => entry.status !== 'failed');
      agent.headquarters = memory?.headquarters;
      agent.foundationCount = memory?.foundationCount;
      if (agent.campBuilder) clanWork.set(agent.team, agent);
      agent.floorCount = memory?.floorCount;
      agent.constructionSearch = memory?.constructionSearch;
      if (learnExpeditionRoutes) agent.expeditionRoutes = memory?.expeditionRoutes;
      agent.experientialMemory = supportsExperientialMemory(memory?.experientialMemory)
        ? normalizeExperientialMemory(memory.experientialMemory) : emptyExperientialMemory();
      agent.waypointAvoidance = Array.isArray(memory?.waypointAvoidance) ? memory.waypointAvoidance : [];
      agent.goalPlan = memory?.goalPlan;
      agent.nextResourceBoxAt = memory?.nextResourceBoxAt;
      agent.nextGroundRecipeAt = memory?.nextGroundRecipeAt;
      agent.nextPileApproachAt = memory?.nextPileApproachAt;
      for (const entry of memory?.recent ?? []) if (entry.status !== 'failed') rememberTeamFind(agent, entry);
      const live = await readSlot(agent.slot);
      const slotState = rosterState(live, serverEpoch);
      const hold = rosterRecoveryHold(live, slotState);
      if (hold) {
        if (hold === 'recorded_death_review') {
          try {
            if (await replaceRecordedDeath(agent, live, serverEpoch)) {
              outcomes.set(agent.slot, 'admitted');
              return agent;
            }
          } catch (error) {
            console.error(agent.slot + ' replacement respawn: ' + error.message);
          }
        }
        outcomes.set(agent.slot, hold);
        return null;
      }
      const command = slotState === 'current' ? live.snapshot.command : null;
      const priorProject = constructionLedgers.get(agent.team);
      if (slotState !== 'current') {
        agent.pending = null;
        const project = recoverConstructionJournal(priorProject, agent.slot, live?.snapshot.command);
        if (project !== priorProject) {
          await savePlannerJson(constructionPath(agent.team), project);
          constructionLedgers.set(agent.team, project);
        }
      }
      const pending = memory?.pendingAction ?? memory?.pendingExpedition;
      if (pending?.id && command?.id === pending.id) agent.pending = pending;
      const build = constructionLedgers.get(agent.team)?.pendingPlacement;
      if (build?.slot === agent.slot && build.id === command?.id) {
        agent.pending = { id: build.id, goal: build.goal, site: build.step };
      }
      const delivery = constructionLedgers.get(agent.team)?.pendingHandoff;
      if (delivery?.offer.from === agent.slot && delivery.id === command?.id) {
        agent.pending = { id: delivery.id, goal: 'deliver_clan_material' };
      }
      const approach = constructionLedgers.get(agent.team)?.handoffApproach;
      if (clanDeliveryEnabled && approach?.from === agent.slot && approach.id === command?.id) {
        agent.pending = { id: approach.id, goal: 'approach_clan_handoff', site: approach.site };
        agent.nextHandoffApproachAt = approach.expiresAt + 85000;
      }
      if (slotState === 'current' && live.snapshot.npc.spawned && freshAlive(live)) {
        if (live.snapshot.npc.sgc_team === agent.team && live.snapshot.npc.sgc_faction === agent.faction) return agent;
        admissionWork = true;
        const id = await issue(agent.slot, rosterCommand(agent, 'sgc_assign_world_squad'));
        await waitForSpawn(agent, id, serverEpoch);
        return agent;
      }
      if (await restoreAttemptMarked(agent.slot)) {
        outcomes.set(agent.slot, 'restore_review_required');
        return null;
      }
      const existing = await stat(savePath(agent.slot)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      const partialArchive = !existing && await persistentPathExists(dirname(savePath(agent.slot)));
      const preserveSurvivor = Boolean(existing || partialArchive || (memory && !live?.snapshot.npc.spawned));
      const usableArchive = existing?.isFile() && existing.size > 0;
      const action = rosterStartAction(slotState, Boolean(usableArchive), preserveSurvivor);
      if (!action) {
        outcomes.set(agent.slot, existing || partialArchive ? 'archive_unusable' : 'archive_missing_for_saved_slot');
        return null;
      }
      admissionWork = true;
      if (action === 'spawn') {
        if (!await spawnFromExpansion(agent, serverEpoch)) {
          outcomes.set(agent.slot, 'admission_state_changed');
          return null;
        }
      } else {
        // The restore mailbox also registers a slot that has no bridge in the current engine process.
        const id = await issue(agent.slot, rosterCommand(agent, action, nextSpawnPoint()));
        await waitForSpawn(agent, id, serverEpoch);
      }
      return agent;
    }));
    const admitted = results.flatMap((result, index) => {
      const slot = cohort[index].slot;
      if (result.status === 'rejected') {
        outcomes.set(slot, result.reason.code === 'EEXIST' ? 'mailbox_busy' : 'attempt_failed');
        console.error(slot + ' roster recovery: ' + result.reason.message);
        return [];
      }
      if (!result.value) return [];
      outcomes.set(slot, 'admitted');
      return [result.value];
    });
    active.push(...admitted);
    // Let native changes settle without holding established actors idle during read-only retries.
    if (!admissionWork && admitted.every(agent => retained.has(agent.slot))) continue;
    probationCohorts += 1;
    await delay(4000);
    const anchorCount = (await Promise.all(anchors.map(readSlot))).filter(freshAlive).length;
    if (await status(active) < anchorCount + active.length - 2) {
      console.error('Population expansion paused because a cohort did not stay healthy');
      break;
    }
    for (const agent of admitted) {
      try { await act(agent, admitted); } catch (error) { console.error(agent.slot + ': ' + error.message); }
    }
  }
  const grouped = Object.groupBy(outcomes.values(), outcome => outcome);
  const counts = Object.fromEntries(Object.entries(grouped).map(([outcome, slots]) => [outcome, slots.length]));
  return { active, recovery: { serverEpoch, sampledAt: Date.now(), slots: roster.length, probationCohorts, counts } };
}

if (!apply) {
  console.log(JSON.stringify({ target, existing: anchors.length, newSlots: roster.length, expansionSpawnPoints: spawnPoints.length, spawnLocations: [...new Set(spawnPoints.map(point => point.location))], roles: profiles.map(profile => profile.role), individualProfiles: Object.keys(individualProfiles).length, hostile: roster.length, groups: new Set(roster.map(agent => agent.team)).size }));
} else {
  let serverEpoch;
  let nextRosterAttempt = 0;
  let active = [];
  let rosterRecovery;
  let anchorRecovery;
  let nextAnchorAttempt = 0;
  const decisionAgents = [...expeditionAnchors, ...roster];
  for (let cycle = 0;; cycle += 1) {
    if (reasoner) void reasoner.refresh();
    const anchorStates = await Promise.all(anchors.map(readSlot));
    const anchorReadAt = Date.now();
    const recentAnchors = anchorStates.filter(entry => snapshotIsRecent(entry, anchorReadAt));
    const sessionAnchor = recentAnchors.reduce((newest, entry) =>
      entry.snapshot.sgc_session && (!newest || entry.written > newest.written) ? entry : newest, null);
    const anchor = sessionAnchor ?? (!serverSession ? recentAnchors[0] : null);
    if (!anchor) {
      for (const agent of decisionAgents) dropObservedReceipt(agent);
      await delay(5000);
      continue;
    }
    const epoch = anchor.written - anchor.snapshot.uptime * 1000;
    const session = anchor.snapshot.sgc_session;
    const restarted = serverEpoch === undefined || (session ? session !== serverSession : epoch > serverEpoch + 30000);
    if (restarted) {
      serverSession = session;
      serverEpoch = epoch;
      anchorRecovery = undefined;
      nextAnchorAttempt = 0;
      deaths.clear();
    }
    const anchorRestoreSupported = [true, 1].includes(anchor.snapshot.sgc_native_anchor_restore);
    if (anchorRestoreSupported && Date.now() >= nextAnchorAttempt) {
      const results = await Promise.allSettled(respawnAnchors.map((agent, index) => restoreSavedAnchor(agent, anchorStates[index], epoch)));
      anchorRecovery = Object.fromEntries(results.map((result, index) => {
        const slot = anchors[index];
        if (result.status === 'fulfilled') return [slot, result.value];
        const outcome = result.reason.code === 'EEXIST' ? 'mailbox_busy' : 'attempt_failed';
        if (outcome === 'attempt_failed') console.error(slot + ' anchor recovery: ' + result.reason.message);
        return [slot, outcome];
      }));
      nextAnchorAttempt = Date.now() + 30000;
    }
    if (restarted || (active.length < roster.length && Date.now() >= nextRosterAttempt)) {
      if (restarted) {
        for (const agent of decisionAgents) {
          agent.modelConsultation = null;
          dropObservedReceipt(agent);
        }
      }
      for (const survivor of expeditionAnchors) {
        try { await respawnIfDead(survivor, serverEpoch); } catch (error) { console.error(survivor.slot + ': ' + error.message); }
      }
      try {
        ({ active, recovery: rosterRecovery } = await bringOnline(serverEpoch, restarted ? [] : active));
      } catch (error) {
        rosterRecovery = { serverEpoch, sampledAt: Date.now(), slots: roster.length, counts: { reconciliation_incomplete: roster.length } };
        console.error(error.message);
        const entries = await Promise.all(roster.map(agent => readSlot(agent.slot)));
        active = roster.filter((agent, index) => {
          const entry = entries[index];
          return rosterState(entry, serverEpoch) === 'current' && entry.snapshot.npc.spawned && freshAlive(entry);
        });
      }
      nextRosterAttempt = Date.now() + 30000;
    }
    if (cycle % 3 === 0) await status(active);
    for (const agent of [...respawnAnchors, ...active]) {
      try { await respawnIfDead(agent, serverEpoch); } catch (error) { console.error(agent.slot + " respawn: " + error.message); }
    }
    for (const agent of [...expeditionAnchors, ...active]) {
      try { await act(agent, active); } catch (error) { console.error(agent.slot + ': ' + error.message); }
      await delay(120);
    }
    const now = Date.now();
    if (now >= nextTelemetryWrite) {
      nextTelemetryWrite = now + 30000;
      const firstRecent = telemetryEvents.findIndex(event => event.at >= now - 3600000);
      telemetryEvents.splice(0, firstRecent < 0 ? telemetryEvents.length : firstRecent);
      const metrics = summarizePlannerWindow(telemetryEvents, [...anchors, ...roster.map(agent => agent.slot)],
        telemetryStarted, now, reasoner?.snapshot());
      if (rosterRecovery) metrics.rosterRecovery = rosterRecovery;
      if (anchorRecovery) metrics.anchorRecovery = anchorRecovery;
      metrics.workload = {
        pid: process.pid, startedAt: performance.timeOrigin, elapsedMs: performance.now(),
        snapshots: snapshotWork, strategicMemory: memoryWork,
        receiptToDispatch: { ...receiptWork, pending: decisionAgents.filter(agent => agent.observedReceipt).length },
      };
      await savePlannerJson(resolve(bridge, 'sgc_planner_metrics.json'), metrics).catch(error => console.error('Metrics: ' + error.message));
    }
    await delay(5000);
  }
}
