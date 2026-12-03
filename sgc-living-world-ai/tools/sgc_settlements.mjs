function materialQuantity(item) {
  if (item.classname === 'BurlapSack') return 1;
  if (item.classname === 'Paper' && item.quantity === 0) return 1;
  return Number.isFinite(item.quantity) ? Math.max(0, item.quantity) : 0;
}

export const starterBoxEntryStages = {
  doorwayFrames: { kind: 'doorwayFrame', classname: 'BSBB_WALLDOOR_FR',
    action: 'sgc_place_bs_planned_doorway', tool: 'BSBB_Blueprint', goal: 'place_clan_doorway', approach: 'approach_doorway' },
  doorways: { kind: 'doorway', classname: 'BSBB_WALLDOOR_PLK',
    action: 'sgc_finish_bs_planned_doorway', tool: 'Hammer', detail: 'Native BS doorway upgrade completed',
    goal: 'finish_clan_doorway', approach: 'approach_doorway_finish' },
  doors: { kind: 'door', classname: 'BSBB_DOOR1_T1', action: 'sgc_place_bs_planned_door', tool: 'BSBB_Blueprint',
    goal: 'place_clan_door', approach: 'approach_door' },
};
export const starterBoxRoofStages = {
  roofFrames: { kind: 'roofFrame', classname: 'BSBB_FLATROOF4_FR', action: 'sgc_place_bs_planned_roof',
    tool: 'BSBB_Blueprint', goal: 'place_clan_roof', approach: 'approach_roof' },
  roofs: { kind: 'roof', classname: 'BSBB_FLATROOF4_T1', action: 'sgc_finish_bs_planned_roof',
    tool: 'Hammer', detail: 'Native BS roof upgrade completed', goal: 'finish_clan_roof', approach: 'approach_roof_finish' },
};
export const starterBoxAdditionalStages = { ...starterBoxEntryStages, ...starterBoxRoofStages };
const plannedStageByKind = new Map(Object.entries(starterBoxAdditionalStages).map(([stage, item]) => [item.kind, stage]));
const legacyAttachments = ['wallFrame', 'wall', 'windowFrame', 'window'];

export function materialDeficits(requirements, inventory) {
  return Object.fromEntries(requirements.map(({ ClassName, Amount }) => {
    const held = inventory.filter(item => item.classname === ClassName && item.health > 0)
      .reduce((sum, item) => sum + materialQuantity(item), 0);
    return [ClassName, Math.max(0, Amount - held)];
  }));
}

export function settlementOverview(agents, costs = {}) {
  const groups = Object.groupBy(agents.filter(agent => /^sgc-squad-\d+$/.test(agent.team)), agent => agent.team);
  return Object.entries(groups).map(([team, members]) => {
    const reports = members.filter(agent => agent.goalPlan?.projectId === team + ':settlement');
    const builders = members.filter(agent => agent.headquarters);
    const deficits = new Set(reports.flatMap(agent => agent.goalPlan.missing ?? []));
    const materials = new Set(Object.values(costs).flat().map(item => item.ClassName));
    const memberMaterials = {};
    for (const member of members.filter(member => member.live)) {
      for (const item of member.inventory ?? []) {
        if (item.health > 0 && materials.has(item.classname)) {
          memberMaterials[item.classname] = (memberMaterials[item.classname] ?? 0) + materialQuantity(item);
        }
      }
    }
    return {
      id: team + ':settlement',
      team,
      headquarters: builders.length === 1 ? builders[0].headquarters : null,
      hasConflictingHeadquartersReports: builders.length > 1,
      outstandingMaterialTypes: [...deficits].sort(),
      memberMaterials,
      potentialHandoffs: reports.flatMap(recipient => {
        const requirements = costs[recipient.goalPlan.stage] ?? [];
        if (!requirements.length) return [];
        const missing = materialDeficits(requirements, recipient.inventory ?? []);
        return materialHandoffOffers(recipient, members, missing);
      }),
      members: members.map(({ slot, name, live, goalPlan, fighting, bleeding }) => ({
        slot, name, live, fighting, bleeding, assignment: goalPlan?.stage ?? null,
        status: goalPlan?.status ?? null,
      })),
    };
  });
}

// A reservation describes intended work. Engine inventory and a matching
// receipt are required before a quantity can be credited to a project.
export function reserveMaterial(project, request, now) {
  const { slot, resource, quantity, expiresAt, commandId } = request;
  const reservations = (project.reservations ?? []).filter(entry => entry.expiresAt > now);
  const unchanged = { ...project, reservations };
  if (!project.members.includes(slot) || !Number.isInteger(quantity) || quantity < 1
    || !Number.isFinite(expiresAt) || expiresAt <= now) return unchanged;
  const assigned = reservations.filter(entry => entry.resource === resource);
  if (assigned.some(entry => entry.slot === slot)) return unchanged;
  const remaining = (project.missing[resource] ?? 0) - assigned.reduce((sum, entry) => sum + entry.quantity, 0);
  if (remaining <= 0) return unchanged;
  return {
    ...unchanged,
    reservations: [...reservations, { slot, resource, quantity: Math.min(remaining, quantity), expiresAt, commandId }],
  };
}

export function reconcileMaterialReservations(reservations, slot, observation, now) {
  return reservations.filter(entry => {
    if (entry.expiresAt <= now) return false;
    if (entry.slot !== slot || !observation) return true;
    const { npc, command } = observation;
    return Boolean(npc.alive) && !(entry.commandId === command?.id && ['done', 'failed'].includes(command.status));
  });
}

export function recordConstructionReceipt(project, pending, command, now) {
  if (!pending?.id || command?.id !== pending.id || command.status !== 'done'
    || !project.members.includes(pending.slot)
    || project.completed.some(entry => entry.id === command.id)) return project;
  const step = pending.step;
  if (!step || typeof step.x !== 'number' || typeof step.z !== 'number'
    || !Number.isFinite(step.x) || !Number.isFinite(step.z)) return project;
  if (!verifiedConstructionStep(step, command)) return project;
  const progress = constructionProgress(project);
  const pose = command.build_pose;
  const planned = plannedStageByKind.has(step.kind) || (project.layout?.enclosure && legacyAttachments.includes(step.kind));
  const target = planned ? starterBoxWork(project.layout, progress) : null;
  if (planned) {
    if (!matchesPlannedRequest(step, target) || !pending.expectedMaterials?.length
      || !matchesPlannedAttachment(pose, target, target.classname)) return project;
  }
  if (pose != null && !planned) {
    const expected = { headquarters: 'BSBB_HQ_T1', frame: 'BSBB_FOUND4_FR', floor: 'BSBB_FOUND4_T1',
      wallFrame: 'BSBB_WALL4_FR', wall: 'BSBB_WALL4_PLK',
      windowFrame: 'BSBB_WALLWIN_FR', window: 'BSBB_WALLWIN_PLK' }[step.kind];
    if (pose.classname !== expected || ![pose.x, pose.y, pose.z, pose.terrain_min_y, pose.terrain_max_y].every(Number.isFinite)
      || pose.terrain_min_y > pose.terrain_max_y) return project;
    if (legacyAttachments.includes(step.kind)) {
      if (pose.host_classname !== 'BSBB_FOUND4_T1'
        || ![pose.host_x, pose.host_y, pose.host_z].every(Number.isFinite)
        || pose.host_receiver !== step.receiver || pose.host_male !== step.male
        || Math.hypot(pose.host_x - step.x, pose.host_z - step.z) > 0.35
        || Math.hypot(pose.x - pose.host_x, pose.z - pose.host_z) > 3.5) return project;
    } else if (Math.hypot(pose.x - step.x, pose.z - step.z) > 0.35) {
      return project;
    }
    if (step.kind === 'frame' && pending.freeBuild && project.layout) {
      const planned = project.layout.nodes.find(node => node.site.x === step.x && node.site.z === step.z);
      const supportHeight = planned && expectedTileElevation(project.layout, planned);
      if (Number.isFinite(supportHeight) && Math.abs(pose.y - supportHeight) > 0.12) return project;
    }
  }
  const materials = command.materials_used;
  const needsMaterialProof = pending.expectedMaterials?.length > 0;
  if (needsMaterialProof || materials?.length) {
    if (!validConstructionMaterialUse(materials, pending.expectedMaterials)) return project;
  } else if (materials != null && !Array.isArray(materials)) {
    return project;
  }
  const groups = Object.groupBy(project.completed, entry => entry.kind);
  const count = kind => groups[kind]?.length ?? 0;
  const sameSite = entry => entry.x === step.x && entry.z === step.z;
  if (step.kind === 'headquarters') {
    if (count('headquarters')) return project;
  } else if (step.kind === 'frame') {
    if ((!count('headquarters') && !pending.freeBuild) || count('frame') >= 4 || groups.frame?.some(entry => entry.x === step.x && entry.z === step.z)) return project;
  } else if (step.kind === 'floor') {
    if (!groups.frame?.some(entry => entry.x === step.x && entry.z === step.z)
      || groups.floor?.some(entry => entry.x === step.x && entry.z === step.z)) return project;
  } else if (!planned && step.kind === 'wallFrame') {
    if (progress.frames.length < 4 || progress.floors.length < 4
      || !groups.floor?.some(sameSite) || count('wallFrame')) return project;
  } else if (!planned && step.kind === 'wall') {
    if (!groups.wallFrame?.some(sameSite) || count('wall')) return project;
  } else if (!planned && step.kind === 'windowFrame') {
    if (!count('wall') || progress.floors.length < 4
      || !groups.floor?.some(sameSite) || count('windowFrame')) return project;
  } else if (!planned && step.kind === 'window') {
    if (!groups.windowFrame?.some(sameSite) || count('window')) return project;
  } else if (!planned) {
    return project;
  }
  const next = { ...project, completed: [...project.completed, {
    kind: step.kind, x: step.x, z: step.z, id: command.id, slot: pending.slot, at: now, evidence: command.detail,
    ...(target && { edgeId: target.edge.id }),
    ...(pose && { nativePose: { ...pose } }),
    ...(materials?.length ? { materialsUsed: materials.map(({ classname, quantity, ground_quantity }) =>
      ({ classname, quantity, fromGround: ground_quantity })) } : {}),
  }] };
  if (pending.freeBuild && ['frame', 'floor'].includes(step.kind)) {
    const frame = next.completed.find(entry => entry.kind === 'frame');
    const layout = project.layout ?? foundationLayout(frame, project.completed);
    const nodes = layout.nodes.map(node => {
      if (node.site.x !== step.x || node.site.z !== step.z) return node;
      const measured = pose ? { elevation: pose.y, terrainRange: [pose.terrain_min_y, pose.terrain_max_y] } : {};
      return step.kind === 'frame' ? { ...node, ...measured, state: 'placed', frameReceipt: command.id }
        : { ...node, ...measured, state: 'completed', floorReceipt: command.id };
    });
    const nextLayout = { ...layout, nodes };
    const enclosure = starterBoxEnclosure(nextLayout);
    return { ...next, layout: enclosure ? { ...nextLayout, enclosure } : nextLayout };
  }
  return next;
}

function validConstructionMaterialUse(materials, requirements) {
  if (!Array.isArray(materials) || !materials.length) return false;
  const quantities = new Map();
  for (const material of materials) {
    if (!material || typeof material.classname !== 'string' || !material.classname
      || !Number.isInteger(material.quantity) || material.quantity <= 0
      || !Number.isInteger(material.ground_quantity) || material.ground_quantity < 0
      || material.ground_quantity > material.quantity || quantities.has(material.classname)) return false;
    quantities.set(material.classname, material.quantity);
  }
  return !requirements?.length || (quantities.size === requirements.length
    && requirements.every(({ ClassName, Amount }) => quantities.get(ClassName) === Amount));
}

function verifiedConstructionStep(step, command) {
  const detail = command.detail ?? '';
  const entry = starterBoxAdditionalStages[plannedStageByKind.get(step.kind)];
  if (entry) {
    if (command.action !== entry.action) return false;
    if (entry.detail) return detail === entry.detail;
    return placedAtPose(detail, entry.classname, command.build_pose);
  }
  if (step.kind === 'floor') {
    return command.action === 'sgc_finish_bs_floor'
      && ['Owned floor is finished', 'Native BS floor upgrade completed'].includes(detail);
  }
  if (['wallFrame', 'wall', 'windowFrame', 'window'].includes(step.kind)) {
    const expected = { wallFrame: 'BSBB_WALL4_FR', wall: 'BSBB_WALL4_PLK',
      windowFrame: 'BSBB_WALLWIN_FR', window: 'BSBB_WALLWIN_PLK' }[step.kind];
    const action = { wallFrame: step.action === 'sgc_place_bs_planned_wall' ? step.action : 'sgc_place_bs_wall',
      wall: step.action === 'sgc_finish_bs_planned_wall' ? step.action : 'sgc_finish_bs_wall',
      windowFrame: 'sgc_place_bs_window', window: 'sgc_finish_bs_window' }[step.kind];
    const pose = command.build_pose;
    const finish = step.kind === 'wall' || step.kind === 'window';
    const expectedDetail = step.kind === 'wall' ? 'Native BS wall upgrade completed'
      : 'Native BS window upgrade completed';
    if (command.action !== action || (finish ? detail !== expectedDetail : !detail.startsWith('Placed native ' + expected + ' at '))
      || pose?.classname !== expected || pose.host_classname !== 'BSBB_FOUND4_T1'
      || pose.host_receiver !== step.receiver || pose.host_male !== step.male
      || ![pose.x, pose.y, pose.z, pose.host_x, pose.host_y, pose.host_z].every(Number.isFinite)
      || Math.hypot(pose.host_x - step.x, pose.host_z - step.z) > 0.35) return false;
    if (finish) return true;
    return placedAtPose(detail, expected, pose);
  }
  const headquarters = step.kind === 'headquarters';
  const expected = headquarters ? 'BSBB_HQ_T1' : 'BSBB_FOUND4_FR';
  if (command.action !== (headquarters ? 'sgc_place_bs_hq' : 'sgc_place_bs_foundation')) return false;
  if (detail === 'Already placed native ' + expected
    || (!headquarters && detail === 'Already placed native BSBB_FOUND4_T1')) return true;
  const prefix = 'Placed native ' + expected + ' at ';
  if (!detail.startsWith(prefix)) return false;
  const vector = /^<(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+)>$/.exec(detail.slice(prefix.length));
  const coords = vector?.slice(1).map(Number);
  return coords && coords.every(Number.isFinite)
    && Math.hypot(coords[0] - step.x, coords[2] - step.z) <= 0.35;
}

function placedAtPose(detail, classname, pose) {
  const prefix = 'Placed native ' + classname + ' at ';
  if (!pose || !detail.startsWith(prefix)) return false;
  const vector = /^<(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+)>$/.exec(detail.slice(prefix.length));
  const coords = vector?.slice(1).map(Number);
  return coords && coords.every(Number.isFinite)
    && Math.hypot(coords[0] - pose.x, coords[2] - pose.z) <= 0.35;
}

export function constructionProgress(project) {
  const completed = project?.completed ?? [];
  const headquarters = completed.find(step => step.kind === 'headquarters') ?? null;
  const frames = completed.filter(step => step.kind === 'frame');
  const floors = completed.filter(step => step.kind === 'floor');
  const wallFrames = completed.filter(step => step.kind === 'wallFrame');
  const walls = completed.filter(step => step.kind === 'wall');
  const windowFrames = completed.filter(step => step.kind === 'windowFrame');
  const windows = completed.filter(step => step.kind === 'window');
  const doorwayFrames = completed.filter(step => step.kind === 'doorwayFrame');
  const doorways = completed.filter(step => step.kind === 'doorway');
  const doors = completed.filter(step => step.kind === 'door');
  const roofFrames = completed.filter(step => step.kind === 'roofFrame');
  const roofs = completed.filter(step => step.kind === 'roof');
  return { headquarters, frames, floors, wallFrames, walls, windowFrames, windows, doorwayFrames, doorways, doors,
    roofFrames, roofs };
}

export function shouldAdvanceSettlementSite(project, goal) {
  if (!project || project.pendingPlacement) return false;
  if (goal === 'place_clan_hq') return true;
  return goal === 'place_clan_foundation' && project.freeBuild && constructionProgress(project).frames.length === 0;
}

export function settlementStage({ headquarters, frames, floors, wallFrames = 0, walls = 0,
  windowFrames = 0, windows = 0 }, blueprint, freeBuild, layout, progress) {
  if (!headquarters && !freeBuild) return blueprint ? 'headquarters' : 'blueprint';
  if (freeBuild && floors < frames) return 'floors';
  if (layout?.foundationBlocked) return 'frames';
  if (frames < 4) return freeBuild && !blueprint ? 'blueprint' : 'frames';
  if (floors < frames) return 'floors';
  if (layout?.enclosure) {
    const work = starterBoxWork(layout, progress);
    return work ? work.stage : 'enclosure';
  }
  if (wallFrames < 1) return 'wallFrames';
  if (walls < 1) return 'walls';
  if (windowFrames < 1) return 'windowFrames';
  if (windows < 1) return 'windows';
  return null;
}

const sameFoundationSite = (first, second) => first.x === second.x && first.z === second.z;

function foundationLayout(first, completed, offsetX = 0, offsetZ = 0, previousNodes = []) {
  const sites = Array.from({ length: 4 }, (_, index) =>
    ({ x: first.x + offsetX + (index % 2) * 4, y: 0, z: first.z + offsetZ + Math.floor(index / 2) * 4 }));
  const retained = sites.map(site => previousNodes.find(node => sameFoundationSite(node.site, site))?.id);
  const unused = sites.map((_, index) => `tile-${index + 1}`).filter(id => !retained.includes(id));
  const ids = retained.map(id => id ?? unused.shift());
  const distanceFromAnchor = site => Math.abs(first.x - site.x) + Math.abs(first.z - site.z);
  const nodes = sites.map((site, index) => {
    const parents = sites.flatMap((neighbor, parentIndex) =>
      Math.abs(neighbor.x - site.x) + Math.abs(neighbor.z - site.z) === 4 && distanceFromAnchor(neighbor) < distanceFromAnchor(site)
        ? [ids[parentIndex]] : []);
    const atSite = completed.filter(entry => entry.x === site.x && entry.z === site.z);
    const frame = atSite.find(entry => entry.kind === 'frame');
    const floor = atSite.find(entry => entry.kind === 'floor');
    const measured = floor?.nativePose ?? frame?.nativePose;
    return { id: ids[index], site, supports: parents, state: floor ? 'completed' : frame ? 'placed' : 'planned',
      ...(measured && { elevation: measured.y, terrainRange: [measured.terrain_min_y, measured.terrain_max_y] }),
      ...(frame && { frameReceipt: frame.id }), ...(floor && { floorReceipt: floor.id }) };
  });
  return { version: 1, template: 'bs-found4-2x2', nodes };
}

function retainFoundationRejection(project, step, command) {
  const layout = project.layout;
  const pieces = project.completed.filter(entry => entry.kind === 'frame' || entry.kind === 'floor');
  const anchor = pieces.find(entry => entry.kind === 'frame');
  if (!anchor || !layout.nodes.some(node => node.state === 'planned' && sameFoundationSite(node.site, step))) return project;
  const rejectedSites = [...(layout.rejectedSites ?? []), { x: step.x, z: step.z, receipt: command.id, detail: command.detail }];
  const next = [[0, 0], [-4, 0], [0, -4], [-4, -4]]
    .map(([x, z]) => foundationLayout(anchor, pieces, x, z, layout.nodes))
    .find(candidate => pieces.every(piece => candidate.nodes.some(node => sameFoundationSite(node.site, piece)))
      && !candidate.nodes.some(node => rejectedSites.some(site => sameFoundationSite(node.site, site))));
  const revised = next ? { ...next, enclosure: starterBoxEnclosure(next) } : { ...layout, foundationBlocked: true };
  return { ...project, layout: { ...revised, rejectedSites }, pendingPlacement: null };
}

export function starterBoxEnclosure(layout) {
  if (layout?.template !== 'bs-found4-2x2' || !Array.isArray(layout.nodes) || layout.nodes.length !== 4) return null;
  if (layout.nodes.some(node => !node?.id || ![node.site?.x, node.site?.z].every(Number.isFinite))
    || new Set(layout.nodes.map(node => node.id)).size !== 4) return null;
  const first = { x: Math.min(...layout.nodes.map(node => node.site.x)), z: Math.min(...layout.nodes.map(node => node.site.z)) };
  // BS catalog axes are flipped into the zero-yaw DayZ world axes.
  const offsets = { North: [0, -2], East: [-2, 0], South: [0, 2], West: [2, 0] };
  const tiles = [
    { x: 0, z: 0, sides: ['North', 'East'] },
    { x: 4, z: 0, sides: ['North', 'West'] },
    { x: 0, z: 4, sides: ['South', 'East'] },
    { x: 4, z: 4, sides: ['South', 'West'] },
  ].map(tile => ({
    ...tile,
    id: layout.nodes.find(node => node.site.x === first.x + tile.x && node.site.z === first.z + tile.z)?.id,
  }));
  if (tiles.some(tile => !tile.id)) return null;

  const entry = tiles[0].id + ':North';
  const perimeter = tiles.flatMap(({ id, x, z, sides }) => sides.map(receiver => {
    const edge = id + ':' + receiver;
    const doorway = edge === entry;
    const [dx, dz] = offsets[receiver];
    return {
      id: edge, host: id, receiver, male: 'Bottom', x: first.x + x + dx, z: first.z + z + dz,
      outward: { x: dx / 2, z: dz / 2 },
      frameClass: doorway ? 'BSBB_WALLDOOR_FR' : 'BSBB_WALL4_FR',
      finishedClass: doorway ? 'BSBB_WALLDOOR_PLK' : 'BSBB_WALL4_PLK',
    };
  }));
  const roof = tiles.map(({ id, sides }) => ({
    id: id + ':roof', tile: id, supports: sides.map(side => id + ':' + side),
    frameClass: 'BSBB_FLATROOF4_FR', finishedClass: 'BSBB_FLATROOF4_T1',
  }));
  return {
    version: 2,
    perimeter,
    door: { host: entry, receiver: 'Door', male: 'Door', finishedClass: 'BSBB_DOOR1_T1' },
    roof,
    cabinet: { tile: tiles[1].id, finishedClass: 'BSBB_HQ_T1', optional: true },
  };
}

export function settlementWallTarget(layout, progress, stage) {
  const wall = stage === 'wallFrames' || stage === 'walls';
  if (!layout?.enclosure) {
    const host = progress.floors[wall ? 0 : 1];
    return host ? { host, receiver: 'North', male: 'Bottom' } : null;
  }
  if (!wall) return null;
  const target = starterBoxWork(layout, progress);
  return target?.stage === stage ? target : null;
}

function starterBoxFloors(layout, progress) {
  if (!progress?.floors) return null;
  const floors = layout.nodes.map(tile => progress.floors.find(piece => tile.state === 'completed'
    && tile.floorReceipt && piece.id === tile.floorReceipt && piece.x === tile.site.x && piece.z === tile.site.z
    && piece.nativePose?.classname === 'BSBB_FOUND4_T1' && Number.isFinite(piece.nativePose.y)
    && Math.hypot(piece.nativePose.x - tile.site.x, piece.nativePose.z - tile.site.z) <= 0.35));
  if (floors.some(floor => !floor)) return null;
  const heights = floors.map(floor => floor.nativePose.y);
  return Math.max(...heights) - Math.min(...heights) <= 0.12
    ? new Map(layout.nodes.map((tile, index) => [tile.id, floors[index]])) : null;
}

function matchesAttachment(pose, { host, edge, receiver, male }, classname) {
  return pose?.classname === classname && pose.host_classname === host.nativePose.classname
    && pose.host_receiver === receiver && pose.host_male === male
    && [pose.x, pose.y, pose.z, pose.host_x, pose.host_y, pose.host_z, pose.terrain_min_y, pose.terrain_max_y].every(Number.isFinite)
    && pose.terrain_min_y <= pose.terrain_max_y
    && Math.hypot(pose.host_x - host.x, pose.host_z - host.z) <= 0.35
    && Math.abs(pose.host_y - host.nativePose.y) <= 0.25
    && Math.hypot(pose.x - edge.x, pose.z - edge.z) <= 0.35;
}

function matchingAttachment(records, target, classname) {
  return records?.find(piece => (!piece.edgeId || piece.edgeId === target.edge.id)
    && piece.x === target.host.x && piece.z === target.host.z && matchesPlannedAttachment(piece.nativePose, target, classname));
}

function matchesPlannedAttachment(pose, target, classname) {
  if (!matchesAttachment(pose, target, classname)) return false;
  if (!target.roofSupport) return true;
  const actual = pose.roof_support;
  const expected = target.roofSupport;
  return Math.abs(pose.y - target.roofHeight) <= 0.25
    && actual?.classname === expected.nativePose.classname && actual.receiver === 'Top' && actual.male === expected.male
    && Math.hypot(actual.x - expected.x, actual.z - expected.z) <= 0.35
    && Math.abs(actual.y - expected.nativePose.y) <= 0.25;
}

function starterBoxWork(layout, progress) {
  if (!layout?.enclosure) return null;
  const enclosure = starterBoxEnclosure(layout);
  const floors = enclosure && starterBoxFloors(layout, progress);
  if (!floors) return null;
  const walls = enclosure.perimeter.filter(edge => edge.id !== enclosure.door.host);
  const first = walls.find(edge => edge.receiver === 'North');
  const wallWork = edge => {
    const target = { host: floors.get(edge.host), edge, receiver: edge.receiver, male: edge.male };
    if (matchingAttachment(progress.walls, target, edge.finishedClass)) return null;
    return matchingAttachment(progress.wallFrames, target, edge.frameClass)
      ? { ...target, kind: 'wall', stage: 'walls', classname: edge.finishedClass, action: 'sgc_finish_bs_planned_wall' }
      : { ...target, kind: 'wallFrame', stage: 'wallFrames', classname: edge.frameClass, action: 'sgc_place_bs_planned_wall' };
  };
  const initial = wallWork(first);
  if (initial) return initial;
  const entry = starterBoxEntryWork(enclosure, floors, progress);
  if (entry) return entry;
  for (const edge of walls) {
    if (edge === first) continue;
    const work = wallWork(edge);
    if (work) return work;
  }
  return starterBoxRoofWork(enclosure, floors, progress);
}

function starterBoxEntryWork(enclosure, floors, progress) {
  const edge = enclosure.perimeter.find(piece => piece.id === enclosure.door.host);
  const host = floors.get(edge.host);
  const support = { host, edge, receiver: edge.receiver, male: edge.male };
  if (!matchingAttachment(progress.doorwayFrames, support, edge.frameClass)) {
    return { ...support, stage: 'doorwayFrames', ...starterBoxEntryStages.doorwayFrames };
  }
  const doorway = matchingAttachment(progress.doorways, support, edge.finishedClass);
  if (!doorway) return { ...support, stage: 'doorways', ...starterBoxEntryStages.doorways };

  const doorwayPose = doorway.nativePose;
  const hinge = { host: { x: doorwayPose.x, z: doorwayPose.z, nativePose: doorwayPose }, edge,
    receiver: enclosure.door.receiver, male: enclosure.door.male };
  return matchingAttachment(progress.doors, hinge, enclosure.door.finishedClass)
    ? null : { ...hinge, stage: 'doors', ...starterBoxEntryStages.doors };
}

function starterBoxRoofWork(enclosure, floors, progress) {
  for (const panel of enclosure.roof) {
    const floor = floors.get(panel.tile);
    const walls = panel.supports.map(id => {
      const edge = enclosure.perimeter.find(piece => piece.id === id);
      const support = { host: floor, edge, receiver: edge.receiver, male: edge.male };
      const records = id === enclosure.door.host ? progress.doorways : progress.walls;
      const piece = matchingAttachment(records, support, edge.finishedClass);
      return piece && { x: piece.nativePose.x, z: piece.nativePose.z, nativePose: piece.nativePose, male: edge.receiver, edge };
    });
    if (walls.some(wall => !wall) || Math.abs(walls[0].nativePose.y - walls[1].nativePose.y) > 0.12) return null;
    const host = walls.find(wall => wall.nativePose.classname === 'BSBB_WALL4_PLK');
    const target = { host, receiver: 'Top', male: host.male, approachEdge: host.edge,
      edge: { id: panel.id, x: floor.x, z: floor.z }, roofHeight: floor.nativePose.y + 3,
      roofSupport: walls.find(wall => wall !== host) };
    if (matchingAttachment(progress.roofs, target, panel.finishedClass)) continue;
    return matchingAttachment(progress.roofFrames, target, panel.frameClass)
      ? { ...target, stage: 'roofs', ...starterBoxRoofStages.roofs }
      : { ...target, stage: 'roofFrames', ...starterBoxRoofStages.roofFrames };
  }
  return { stage: null };
}

export function settlementAdditionalTarget(layout, progress, stage) {
  if (!Object.hasOwn(starterBoxAdditionalStages, stage)) return null;
  const target = starterBoxWork(layout, progress);
  return target?.stage === stage ? target : null;
}

export function settlementAttachmentFields(target) {
  const { edge, roofSupport } = target;
  return { bs_edge_x: edge.x, bs_edge_z: edge.z, edgeId: edge.id,
    ...(roofSupport && { bs_roof_male: target.male, bs_roof_other_male: roofSupport.male,
      bs_roof_other_x: roofSupport.x, bs_roof_other_z: roofSupport.z, bs_roof_y: target.roofHeight }) };
}

function matchesPlannedRequest(step, target) {
  return target && step.kind === target.kind && step.action === target.action && step.receiver === target.receiver && step.male === target.male
    && step.x === target.host.x && step.z === target.host.z && Number.isFinite(step.y)
    && Math.abs(step.y - target.host.nativePose.y) <= 0.25
    && Object.entries(settlementAttachmentFields(target)).every(([key, value]) =>
      key === 'edgeId' ? !step.edgeId || step.edgeId === value : step[key] === value);
}

function expectedTileElevation(layout, tile) {
  const heights = tile.supports.map(id => layout.nodes.find(node => node.id === id)?.elevation);
  if (heights.length && heights.every(Number.isFinite) && Math.max(...heights) - Math.min(...heights) <= 0.12) {
    return heights[0];
  }
  return null;
}

export function settlementFoundationSite(headquarters, frames, home, attempt, layout) {
  if (layout) {
    if (layout.foundationBlocked) return null;
    const tile = layout.nodes.find(node => node.state === 'planned' && node.supports.every(id =>
      layout.nodes.some(support => support.id === id && support.state === 'completed')));
    return tile ? { ...tile.site, y: expectedTileElevation(layout, tile) ?? tile.site.y } : null;
  }
  if (headquarters) return { x: headquarters.x + 6 + (frames.length % 2) * 4,
    y: 0, z: headquarters.z + Math.floor(frames.length / 2) * 4 };
  if (frames.length) return { x: frames[0].x + (frames.length % 2) * 4,
    y: 0, z: frames[0].z + Math.floor(frames.length / 2) * 4 };
  if (!home || attempt >= 24) return null;
  const angle = (attempt % 8) * Math.PI / 4;
  const radius = 4 + Math.floor(attempt / 8) * 8;
  return { x: home.x + Math.cos(angle) * radius, y: 0, z: home.z + Math.sin(angle) * radius };
}

export function floorSupplyInventory(inventory, nearby, site, position, radius) {
  if (!site || !(radius > 0)) return inventory;
  return [...inventory, ...nearby.filter(item => item.kind === 'bs_supply'
    && Math.hypot(item.supply_site_x - site.x, item.supply_site_z - site.z) <= 0.35
    && Math.hypot(item.x - position.x, item.y - position.y, item.z - position.z) <= radius
    && item.resource_quantity > 0).map(item => ({ classname: item.classname, quantity: item.resource_quantity, health: 1 }))];
}

export function planSiteSupply(bill, inventory, nearby, site, position, radius) {
  const stock = floorSupplyInventory([], nearby, site, position, radius);
  const deficits = materialDeficits(bill, [...inventory, ...stock]);
  const needed = bill.filter(item => deficits[item.ClassName] > 0);
  if (!site || !(radius > 0)) return { needed, haul: null };
  const unstocked = materialDeficits(bill, stock);
  const held = inventory.filter(item => item.health > 0 && materialQuantity(item) > 0 && Object.hasOwn(deficits, item.classname));
  // A complete bill can still require a drop before equipping the work tool.
  const haul = held.find(item => item.in_hands) ?? (needed.length ? held.find(item => unstocked[item.classname] > 0) : null);
  return { needed, haul: haul ?? null };
}

export function nextSettlementMaterials(project, agents, costs) {
  const progress = constructionProgress(project);
  const { headquarters, frames, floors, wallFrames, walls, windowFrames, windows } = progress;
  const active = agents.filter(agent => agent.live && Array.isArray(agent.inventory));
  const has = (agent, classname) => agent.inventory.some(item => item.classname === classname && item.health > 0);
  const stage = settlementStage({ headquarters, frames: frames.length, floors: floors.length,
    wallFrames: wallFrames.length, walls: walls.length, windowFrames: windowFrames.length, windows: windows.length },
    active.some(agent => has(agent, 'BSBB_Blueprint')), project?.freeBuild, project?.layout, progress);
  if (stage === 'frames' && project?.layout?.foundationBlocked) return null;
  const requirements = costs[stage];
  if (!requirements?.length) return null;
  const tool = starterBoxAdditionalStages[stage]?.tool ?? { headquarters: 'BSBB_Blueprint', frames: 'BSBB_Blueprint', floors: 'Hammer',
    wallFrames: 'BSBB_Blueprint', walls: 'Hammer', windowFrames: 'BSBB_Blueprint', windows: 'Hammer' }[stage];
  const candidates = active.filter(agent => !tool || has(agent, tool)).map(agent => {
    const deficits = materialDeficits(requirements, agent.inventory);
    const need = requirements.reduce((sum, item) => sum + deficits[item.ClassName] / item.Amount, 0);
    return { slot: agent.slot, deficits, need };
  }).sort((a, b) => a.need - b.need || a.slot.localeCompare(b.slot));
  return {
    stage, requiredTool: tool ?? null,
    required: Object.fromEntries(requirements.map(item => [item.ClassName, item.Amount])),
    closestToReady: candidates[0]?.slot ?? null,
    deficits: candidates[0]?.deficits ?? null,
  };
}

export function reserveConstructionStep(project, request) {
  const kind = request.step?.kind;
  const entryStage = plannedStageByKind.has(kind);
  if (!project || project.pendingPlacement || !request.id || !project.members.includes(request.slot)
    || (!entryStage && !['headquarters', 'frame', 'floor', 'wallFrame', 'wall', 'windowFrame', 'window'].includes(kind))
    || ![request.step.x, request.step.z].every(Number.isFinite)) return project;
  const progress = constructionProgress(project);
  const pendingPlacement = { ...request, ...(project.freeBuild ? { freeBuild: true } : {}) };
  if (entryStage || (project.layout?.enclosure && legacyAttachments.includes(kind))) {
    const target = starterBoxWork(project.layout, progress);
    if (!request.expectedMaterials?.length || !matchesPlannedRequest(request.step, target)) return project;
    return { ...project, pendingPlacement: { ...pendingPlacement, step: { ...request.step, edgeId: target.edge.id } } };
  }
  const sameSite = entry => entry.x === request.step.x && entry.z === request.step.z;
  if (project.layout && request.step.kind === 'frame') {
    if (project.layout.foundationBlocked) return project;
    const nodes = project.layout.nodes;
    const tile = nodes.find(node => sameSite(node.site));
    if (!tile || tile.state !== 'planned' || tile.supports.some(id =>
      !nodes.some(node => node.id === id && node.state === 'completed'))) return project;
  }
  if ((request.step.kind === 'headquarters' && progress.headquarters)
    || (request.step.kind === 'frame' && ((!progress.headquarters && !project.freeBuild) || progress.frames.length >= 4 || progress.frames.some(sameSite)))
    || (request.step.kind === 'floor' && (!progress.frames.some(sameSite) || progress.floors.some(sameSite)))
    || (legacyAttachments.includes(request.step.kind)
      && (progress.frames.length < 4 || progress.floors.length < 4 || !progress.floors.some(sameSite)
        || request.step.receiver !== 'North' || request.step.male !== 'Bottom'))
    || (request.step.kind === 'wallFrame' && progress.wallFrames.length)
    || (request.step.kind === 'wall' && (!progress.wallFrames.some(sameSite) || progress.walls.length))
    || (request.step.kind === 'windowFrame' && (!progress.walls.length || progress.windowFrames.length))
    || (request.step.kind === 'window' && (!progress.windowFrames.some(sameSite) || progress.windows.length))) return project;
  return { ...project, pendingPlacement };
}

export function recoverConstructionJournal(project, slot, previousCommand) {
  const pending = project?.pendingPlacement;
  if (!pending || pending.slot !== slot) return project;
  const step = pending.step;
  const alreadyRecorded = step && project.completed.some(entry => entry.id === pending.id && entry.slot === slot
    && entry.kind === step.kind && entry.x === step.x && entry.z === step.z);
  if (alreadyRecorded) return { ...project, pendingPlacement: null };

  const receipt = previousCommand?.id === pending.id && ['done', 'failed'].includes(previousCommand.status)
    ? previousCommand : null;
  if (pending.verification === 'required' && (pending.priorReceipt || !receipt)) return project;
  return { ...project, pendingPlacement: {
    ...pending, verification: 'required', ...(receipt && { priorReceipt: receipt }),
  } };
}

export function settleConstructionStep(project, command, now) {
  const pending = project?.pendingPlacement;
  if (!pending || pending.id !== command?.id || !['done', 'failed'].includes(command.status)) return project;
  if (command.status === 'done') {
    const next = recordConstructionReceipt(project, pending, command, now);
    if (next !== project) return { ...next, pendingPlacement: null };
  } else {
    if (pending.verification === 'required') return project;
    const layout = project.layout;
    if (pending.freeBuild && layout?.template === 'bs-found4-2x2' && pending.step.kind === 'frame'
      && command.action === 'sgc_place_bs_foundation' && /^BS placement rejected: #STR_BS_REASON_(BURIED|LEGS)$/.test(command.detail)
      && project.completed.every(entry => ['headquarters', 'frame', 'floor'].includes(entry.kind))) {
      const cleanRejection = (command.materials_used == null || Array.isArray(command.materials_used) && !command.materials_used.length)
        && (command.build_pose == null || typeof command.build_pose === 'object'
          && !Array.isArray(command.build_pose) && Object.keys(command.build_pose).length === 0);
      if (cleanRejection) {
        const revised = retainFoundationRejection(project, pending.step, command);
        if (revised !== project) return revised;
      }
      return { ...project, pendingPlacement: { ...pending, verification: 'required', detail: command.detail } };
    }
    if (typeof command.detail === 'string' && command.detail.trim()
      && !/outside the planned grid|outcome unconfirmed/i.test(command.detail)) {
      return { ...project, pendingPlacement: null };
    }
  }
  return { ...project, pendingPlacement: { ...pending, verification: 'required', detail: command.detail ?? '' } };
}

// An offer is a short-lived planning preference, not permission to move
// inventory or advance construction. Members can decline independently.
export function chooseSettlementWorker(members, task, incumbent, now) {
  const rating = task.kind === 'build' ? 'build' : 'explore';
  const candidates = members.flatMap(member => {
    if (!member.live || member.fighting || member.bleeding || !member.position || !member.profile
      || member.declinedUntil > now || !task.eligibleSlots.includes(member.slot)) return [];
    const { ratings, traits } = member.profile;
    const distance = Math.hypot(member.position.x - task.position.x, member.position.z - task.position.z);
    const willingness = traits.loyalty * 0.65 + traits.ambition * 0.2 + ratings[rating] * 5
      - traits.independence * 0.25 - (task.danger ?? 0) * traits.caution / 100;
    if (willingness < 35) return [];
    return [{ slot: member.slot, score: willingness + ratings[rating] * 5 - Math.min(distance / 25, 20) }];
  });
  if (incumbent?.expiresAt > now && candidates.some(member => member.slot === incumbent.slot)) return incumbent;
  candidates.sort((a, b) => b.score - a.score || a.slot.localeCompare(b.slot));
  return candidates[0] ? { slot: candidates[0].slot, expiresAt: now + 90000 } : null;
}

export function assignSettlementBuilder(project, members, stage, position, now) {
  if (!project || project.pendingPlacement) return project;
  const available = members.filter(member => project.members.includes(member.slot));
  const incumbent = project.builderAssignment?.stage === stage ? project.builderAssignment : null;
  const selected = chooseSettlementWorker(available, {
    kind: 'build', position, eligibleSlots: available.map(member => member.slot),
  }, incumbent, now);
  if (selected && selected === incumbent) return project;
  if (!selected && !project.builderAssignment) return project;
  return { ...project, builderAssignment: selected && { ...selected, stage, selectedAt: now } };
}

export function materialHandoffOffers(recipient, members, deficits, maxDistance = 2) {
  if (!recipient?.live || recipient.fighting || recipient.bleeding || !recipient.position) return [];
  return members.flatMap(donor => {
    if (donor.slot === recipient.slot || donor.team !== recipient.team || !donor.live
      || donor.fighting || donor.bleeding || !donor.position || !donor.profile) return [];
    const distance = Math.hypot(donor.position.x - recipient.position.x, donor.position.z - recipient.position.z,
      (donor.position.y ?? 0) - (recipient.position.y ?? 0));
    if (!Number.isFinite(distance) || distance > maxDistance) return [];
    const { traits } = donor.profile;
    if (traits.loyalty - traits.greed * 0.4 - traits.independence * 0.2 < 20) return [];
    return Object.entries(deficits).flatMap(([resource, need]) => {
      if (!Number.isFinite(need) || need <= 0 || donor.goalPlan?.missing?.includes(resource)) return [];
      const first = donor.inventory?.find(item => item.classname === resource && item.health > 0
        && materialQuantity(item) > 0);
      // The bridge identifies the first usable stack by class. Do not
      // advertise a different stack or suggest a partial transfer.
      const quantity = first && materialQuantity(first);
      if (!quantity) return [];
      const available = donor.inventory.filter(item => item.classname === resource && item.health > 0)
        .reduce((sum, item) => sum + materialQuantity(item), 0);
      if (available - quantity < (donor.materialReserve?.[resource] ?? 0)) return [];
      return [{ from: donor.slot, to: recipient.slot, resource, quantity }];
    });
  });
}

export function planClanHandoff(project, { donor, recipient, requirements, tool, builder, observed, enabled, now }) {
  const position = recipient.position;
  const dx = donor.position.x - position.x;
  const dz = donor.position.z - position.z;
  const horizontal = Math.hypot(dx, dz);
  const height = Math.abs(donor.position.y - position.y);
  const distance = Math.hypot(horizontal, height);
  const activeApproach = activeHandoffApproach(project, now);
  if (activeApproach && (activeApproach.from !== donor.slot || activeApproach.to !== recipient.slot)) return null;

  const holds = actor => actor.inventory.some(item => item.classname === tool && item.health > 0);
  const forBuilder = enabled && builder === recipient.slot && tool && holds(recipient);
  const isRunner = forBuilder && donor.slot !== builder && donor.goalPlan?.status === 'active'
    && donor.goalPlan.projectId === project.projectId && !holds(donor);
  const canApproach = forBuilder && observed && !activeApproach && height <= 0.65 && horizontal > 1;
  const runner = isRunner ? { ...donor,
    goalPlan: { ...donor.goalPlan, missing: donor.goalPlan.missing?.filter(item => item === 'Paper') },
    materialReserve: { Paper: donor.materialReserve?.Paper },
  } : donor;
  const offer = materialHandoffOffers(recipient, [runner], materialDeficits(requirements, recipient.inventory), canApproach ? 18 : 2)
    .find(item => (!activeApproach || item.resource === activeApproach.resource)
      && !project.handoffFailures?.some(failure => failure.from === item.from && failure.to === item.to
        && failure.resource === item.resource && failure.retryAt > now));
  if (!offer) return null;
  if (distance <= 2) return { offer, assignedDelivery: Boolean(forBuilder) };
  return { offer, assignedDelivery: true, approach: { action: 'move_to', text: 'sgc_handoff_approach', target: recipient.slot,
    x: position.x + dx / horizontal, y: 0, z: position.z + dz / horizontal } };
}

export function activeHandoffApproach(project, now) {
  const pending = project?.handoffApproach;
  return pending?.expiresAt > now ? pending : null;
}

export function reserveHandoffApproach(project, request, now) {
  if (!project || project.pendingHandoff || project.pendingPlacement || activeHandoffApproach(project, now)
    || !request.id || typeof request.resource !== 'string' || request.from === request.to
    || !project.members.includes(request.from) || !project.members.includes(request.to)) return project;
  return { ...project, handoffApproach: { ...request, expiresAt: now + 35000 } };
}

export function settleHandoffApproach(project, command) {
  if (!project?.handoffApproach || project.handoffApproach.id !== command?.id
    || command.action !== 'move_to' || command.status !== 'failed') return project;
  return { ...project, handoffApproach: null };
}

function handoffObservationAdvances(before, after) {
  return Boolean(before?.live && after?.live && before.slot === after.slot
    && [before.uptime, after.uptime, before.seq, after.seq].every(Number.isFinite)
    && after.uptime >= before.uptime && after.seq > before.seq
    && Array.isArray(before.inventory) && Array.isArray(after.inventory));
}

function handoffMaterialCount(member, resource) {
  return member.inventory.filter(item => item.classname === resource)
    .reduce((sum, item) => sum + materialQuantity(item), 0);
}

export function verifyMaterialHandoff(offer, commandId, before, after) {
  const { from, to, resource, quantity } = offer;
  if (!from || !to || from === to || !commandId || !Number.isFinite(quantity) || quantity <= 0) return 'unconfirmed';
  if (before.sender?.slot !== from || before.recipient?.slot !== to
    || after.sender?.slot !== from || after.recipient?.slot !== to) return 'unconfirmed';
  const receipt = after.sender.command;
  if (receipt?.id !== commandId || receipt.action !== 'sgc_transfer_clan_material'
    || receipt.status !== 'done') return 'unconfirmed';
  if (!handoffObservationAdvances(before.sender, after.sender)
    || !handoffObservationAdvances(before.recipient, after.recipient)) return 'unconfirmed';
  if (!(after.recipient.uptime >= after.sender.uptime)) return 'unconfirmed';
  if (before.recipient.command && before.recipient.command.id !== after.recipient.command?.id) return 'unconfirmed';
  if (handoffMaterialCount(before.sender, resource) - handoffMaterialCount(after.sender, resource) !== quantity
    || handoffMaterialCount(after.recipient, resource) - handoffMaterialCount(before.recipient, resource) !== quantity) return 'unconfirmed';
  return 'confirmed';
}

export function reserveMaterialHandoff(project, request) {
  const { id, offer, before } = request;
  if (!project || project.pendingHandoff || !id || !offer || offer.from === offer.to
    || !project.members.includes(offer.from) || !project.members.includes(offer.to)
    || !Number.isFinite(offer.quantity) || offer.quantity <= 0
    || before?.sender?.slot !== offer.from || before?.recipient?.slot !== offer.to) return project;
  const approach = activeHandoffApproach(project, request.at);
  if (approach && (approach.from !== offer.from || approach.to !== offer.to || approach.resource !== offer.resource)) return project;
  const actors = [before.sender, before.recipient];
  if (!actors.every(actor => actor.live && Number.isFinite(actor.seq) && Number.isFinite(actor.uptime)
    && Array.isArray(actor.inventory))) return project;
  return { ...project, handoffApproach: null, pendingHandoff: request };
}

const handoffObservationMs = 25000;

export function materialHandoffOpen(pending, now) {
  return Boolean(pending && pending.verification !== 'expired' && Number.isFinite(pending.at)
    && now >= pending.at && now < pending.at + handoffObservationMs);
}

export function reconcileMaterialHandoff(project, after, now) {
  const pending = project?.pendingHandoff;
  if (!pending) return project;
  const matchingReceipt = cmd => cmd?.id === pending.id && cmd.action === 'sgc_transfer_clan_material'
    && ['done', 'failed'].includes(cmd.status);
  const observed = after?.sender;
  const sender = pending.afterSender ?? (matchingReceipt(observed?.command)
    && handoffObservationAdvances(pending.before?.sender, observed) ? observed : null);
  const cmd = sender?.command;
  const withinWindow = materialHandoffOpen(pending, now);
  if (withinWindow && cmd && verifyMaterialHandoff(pending.offer, pending.id, pending.before,
    { sender, recipient: after?.recipient }) === 'confirmed') {
    const existing = project.handoffs ?? [];
    return { ...project, pendingHandoff: null, handoffs: [...existing.slice(-29),
      { ...pending.offer, id: pending.id, at: now, detail: cmd.detail }] };
  }
  if (withinWindow && !pending.verification && cmd?.status === 'failed'
    && typeof cmd.detail === 'string' && cmd.detail.trim() && !/unconfirmed/i.test(cmd.detail)
    && handoffObservationAdvances(pending.before?.sender, sender)
    && handoffMaterialCount(pending.before.sender, pending.offer.resource) === handoffMaterialCount(sender, pending.offer.resource)) {
    const { from, to, resource } = pending.offer;
    const prior = (project.handoffFailures ?? []).filter(failure =>
      failure.from !== from || failure.to !== to || failure.resource !== resource);
    return { ...project, pendingHandoff: null, handoffFailures: [...prior.slice(-11), {
      from, to, resource, id: pending.id, at: now, retryAt: now + 120000, detail: cmd.detail,
    }] };
  }
  if (!pending.afterSender && withinWindow && cmd) {
    return { ...project, pendingHandoff: { ...pending, afterSender: sender, verification: 'required', detail: cmd.detail } };
  }
  if (!withinWindow && pending.verification !== 'expired') {
    return { ...project, pendingHandoff: { ...pending, verification: 'expired',
      detail: 'Handoff evidence window elapsed. Verify both inventories before retrying.' } };
  }
  return project;
}
