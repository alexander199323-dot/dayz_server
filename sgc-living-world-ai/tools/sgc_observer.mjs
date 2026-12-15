import { readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { agentProfile } from './sgc_agent_profiles.mjs';
import { observerJsonCache } from './sgc_observer_cache.mjs';
import { activeHandoffApproach, nextSettlementMaterials, settlementOverview } from './sgc_settlements.mjs';
import { bridgeSessionOf, newestTaggedAnchor, observedSurvivorLifecycle } from './sgc_snapshots.mjs';

const directory = new URL('../../profiles/IsuSurvivor/', import.meta.url);
const readAuxiliary = process.env.SGC_OBSERVER_AUX_CACHE === '1'
  ? observerJsonCache(directory).read
  : name => readFile(new URL(name, directory), 'utf8')
    .then(text => JSON.parse(text.replace(/^\uFEFF/, ''))).catch(() => null);
const page = await readFile(new URL('./sgc_observer.html', import.meta.url));
const histories = new Map();
const tracks = new Map();
const anchorFile = /^state_(viktor|birgit|hanna)\.json$/;
let trackedSession = null;
let agents = [];
let projects = [];
let sampledAt = 0;
let metrics = null;
const configuredSize = Number(process.env.SGC_OBSERVER_TARGET ?? 30);
const rosterSize = Number.isInteger(configuredSize) && configuredSize >= 3 && configuredSize <= 102
  ? configuredSize : 30;
let snapshotFiles = 0;
const costFile = await readFile(new URL('../../profiles/BS_BaseBuilding/bs_config.json', import.meta.url), 'utf8')
  .then(raw => JSON.parse(raw.replace(/^\uFEFF/, ''))).catch(() => null);
const costs = { blueprint: [{ ClassName: 'Paper', Amount: 1 }] };
for (const [stage, classname] of Object.entries({ headquarters: 'BSBB_HQ_T1', frames: 'BSBB_FOUND4_FR', floors: 'BSBB_FOUND4_T1' })) {
  costs[stage] = costFile?.CostOverrides?.find(item => item.ClassName === classname)?.Materials ?? [];
}

async function sample() {
  const names = (await readdir(directory)).filter(name => {
    if (anchorFile.test(name)) return true;
    const slot = /^state_sgcworld(\d{2})\.json$/.exec(name);
    return slot && Number(slot[1]) >= 1 && Number(slot[1]) <= rosterSize - 3;
  });
  const entries = await Promise.all(names.map(async filename => {
    const path = new URL(filename, directory);
    try {
      const [file, metadata] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
      return { filename, written: metadata.mtimeMs, snapshot: JSON.parse(file.replace(/^\uFEFF/, '')) };
    } catch {
      return null;
    }
  }));
  const now = Date.now();
  const anchor = newestTaggedAnchor(entries.filter(entry => entry && anchorFile.test(entry.filename)), now, 15000);
  const session = bridgeSessionOf(anchor?.snapshot);
  if (session !== trackedSession) {
    tracks.clear();
    trackedSession = session;
  }
  const snapshots = await Promise.all(entries.filter(Boolean).map(async ({ filename, snapshot, written }) => {
    try {
      const { npc, command, seq, inventory, nearby_age_ms: observationAgeMs } = snapshot;
      if (!npc?.name) return null;
      const slot = filename.slice(6, -5);
      const optional = prefix => readAuxiliary(prefix + slot + '.json');
      const [decision, memory, grudges] = await Promise.all([
        optional('sgc_decision_'), optional('sgc_world_memory_'), optional('sgc_grudges_'),
      ]);
      const ageMs = now - written;
      const sessionMatches = session ? snapshot.sgc_session === session : !snapshot.sgc_session;
      const fresh = ageMs >= 0 && ageMs < 15000 && sessionMatches;
      const lifecycle = observedSurvivorLifecycle(npc, fresh);
      const live = lifecycle === 'physical';
      const position = [npc.pos_x, npc.pos_z].every(Number.isFinite) ? { x: npc.pos_x, z: npc.pos_z } : null;
      const history = histories.get(slot) ?? [];
      const track = tracks.get(slot) ?? [];
      if (fresh && command?.id && command.status) {
        const key = command.id + ':' + command.status;
        if (history[0]?.key !== key) {
          history.unshift({ key, at: now, action: command.action, status: command.status, detail: command.detail });
          history.splice(24);
        }
      }
      if (live && position && track.at(-1)?.seq !== seq) {
        const last = track.at(-1);
        if (last && (seq < last.seq || Math.hypot(last.x - position.x, last.z - position.z) > 300)) track.length = 0;
        track.push({ ...position, seq });
        track.splice(0, Math.max(0, track.length - 90));
      }
      histories.set(slot, history);
      tracks.set(slot, track);
      return {
        slot, name: npc.name, team: npc.sgc_team, faction: npc.sgc_faction, live, fresh, lifecycle, position, seq,
        simulation: live ? {
          tier: npc.sgc_lod_tier === 2 ? 'reduced' : 'full',
          distancePolicy: npc.sgc_lod_tier === 1 || npc.sgc_lod_tier === 2,
          virtualCandidate: Boolean(npc.sgc_lod_virtual_candidate),
          observationAgeMs: Number.isFinite(observationAgeMs) ? observationAgeMs : 0,
        } : null,
        health: npc.health, energy: npc.energy, hydration: npc.water, profile: agentProfile(slot),
        decision: fresh && decision?.id === command?.id ? decision : null,
        memory: memory?.recent?.slice(-6) ?? [], headquarters: memory?.headquarters ?? null,
        goalPlan: memory?.goalPlan ?? null,
        navigationAvoidance: [
          ...(memory?.constructionSearch?.checked ?? [])
            .filter(point => point.until > now && ['blocked', 'unreachable_for_expedition'].includes(point.outcome)),
          ...(memory?.waypointAvoidance ?? []).filter(point => point.until > now)
            .map(point => ({ ...point, key: Math.round(point.x) + ':' + Math.round(point.z), outcome: 'blocked' })),
        ],
        inventory: (inventory ?? []).map(({ classname, quantity, health, worn, in_hands }) => ({
          classname, quantity, health, worn, in_hands,
        })),
        rememberedEnemies: (grudges?.Attackers ?? []).map(key => key.startsWith('ai:') ? key.slice(3) : 'Spelare'),
        bleeding: Boolean(npc.bleeding), fighting: Boolean(npc.fighting), command, history, track,
      };
    } catch {
      return null;
    }
  }));
  snapshotFiles = names.length;
  agents = snapshots.filter(Boolean).sort((a, b) => Number(b.live) - Number(a.live) || a.name.localeCompare(b.name));
  projects = await Promise.all(settlementOverview(agents, costs).map(async project => {
    const readLedger = prefix => readAuxiliary(prefix + project.team + '.json');
    const [ledger, construction] = await Promise.all([readLedger('sgc_reservations_'), readLedger('sgc_construction_')]);
    const confirmedConstruction = construction?.version === 1 && Array.isArray(construction.completed) ? construction.completed : [];
    const pendingHandoff = construction?.version === 1 ? construction.pendingHandoff : null;
    const approach = construction?.version === 1 ? activeHandoffApproach(construction, now) : null;
    const candidate = construction?.version === 1 ? construction.builderAssignment : null;
    const members = agents.filter(agent => agent.team === project.team);
    const nextBuild = nextSettlementMaterials({ completed: confirmedConstruction }, members, costs);
    const builderAssignment = candidate?.expiresAt > now && candidate.stage === nextBuild?.stage
      && members.some(member => member.slot === candidate.slot && member.live && !member.bleeding && !member.fighting)
      ? candidate : null;
    return { ...project, reservations: ledger?.version === 1 && Array.isArray(ledger.reservations)
      ? ledger.reservations.filter(claim => claim.expiresAt > now) : [],
      confirmedConstruction,
      placement: construction?.version === 1 ? construction.pendingPlacement ?? null : null,
      siteAttempts: construction?.version === 1 ? construction.siteAttempt ?? 0 : 0,
      handoff: pendingHandoff ? { ...pendingHandoff.offer, verification: pendingHandoff.verification ?? 'pending',
        detail: pendingHandoff.detail ?? null } : null,
      handoffApproach: approach ? { from: approach.from, to: approach.to, resource: approach.resource } : null,
      confirmedHandoffs: construction?.version === 1 && Array.isArray(construction.handoffs) ? construction.handoffs : [],
      handoffFailures: construction?.version === 1 ? (construction.handoffFailures ?? []).slice(-3) : [],
      builderAssignment,
      nextBuild,
    };
  }));
  const telemetry = await readAuxiliary('sgc_planner_metrics.json');
  metrics = telemetry?.sampledAt > now - 90000 ? telemetry : null;
  sampledAt = now;
}

async function poll() {
  try { await sample(); } catch (error) { console.error(error.message); }
  setTimeout(poll, 1800);
}

const host = '127.0.0.1';
const port = 8790;
const server = createServer((request, response) => {
  if (request.method !== 'GET' || request.headers.host !== host + ':' + port) {
    response.writeHead(403).end();
    return;
  }
  if (request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
  } else if (request.url === '/api/agents') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const live = agents.filter(agent => agent.live);
    const reduced = live.filter(agent => agent.simulation?.tier === 'reduced').length;
    const observedLifecycle = Object.fromEntries(
      Object.entries(Object.groupBy(agents, agent => agent.lifecycle)).map(([state, members]) => [state, members.length]));
    const population = {
      active: live.length,
      rosterCoverage: sampledAt ? {
        expected: rosterSize,
        observed: agents.length,
        missingSnapshot: rosterSize - snapshotFiles,
        unclassifiedSnapshot: snapshotFiles - agents.length,
      } : null,
      simulation: {
        physical: live.length, full: live.length - reduced, reduced, virtual: 0,
        virtualCandidates: live.filter(agent => agent.simulation?.virtualCandidate).length,
      },
      deceased: observedLifecycle.engine_reported_dead ?? 0,
      observedLifecycle,
      factions: [...new Set(live.map(agent => agent.faction).filter(Boolean))],
      settlements: projects.filter(project => project.confirmedConstruction.some(step => step.kind === 'headquarters')).length,
      clans: projects.filter(project => project.members.some(member => member.live)).length,
      expeditions: live.filter(agent => agent.goalPlan?.status === 'active').length,
      activities: Object.groupBy(live, agent => agent.command?.action || 'idle'),
    };
    population.activities = Object.fromEntries(Object.entries(population.activities).map(([action, members]) => [action, members.length]));
    response.end(JSON.stringify({ sampledAt, population, agents, projects, metrics }));
  } else {
    response.writeHead(404).end();
  }
});
server.listen(port, host, () => {
  console.log('SGC Agent Observer: http://' + host + ':' + port + '/');
  void poll();
});
