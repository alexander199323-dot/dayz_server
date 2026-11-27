function materialQuantity(item) {
  if (item.classname === 'Paper' && item.quantity === 0) return 1;
  return Number.isFinite(item.quantity) ? Math.max(0, item.quantity) : 0;
}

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
        if (!['blueprint', 'headquarters', 'frames', 'floors'].includes(recipient.goalPlan.stage)) return [];
        const requirements = costs[recipient.goalPlan.stage] ?? [];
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
  const materials = command.materials_used;
  const needsMaterialProof = pending.expectedMaterials?.length > 0;
  if (needsMaterialProof || materials?.length) {
    if (!validConstructionMaterialUse(materials, pending.expectedMaterials)) return project;
  } else if (materials != null && !Array.isArray(materials)) {
    return project;
  }
  const groups = Object.groupBy(project.completed, entry => entry.kind);
  const count = kind => groups[kind]?.length ?? 0;
  if (step.kind === 'headquarters') {
    if (count('headquarters')) return project;
  } else if (step.kind === 'frame') {
    if (!count('headquarters') || count('frame') >= 4 || groups.frame?.some(entry => entry.x === step.x && entry.z === step.z)) return project;
  } else if (step.kind === 'floor') {
    if (!groups.frame?.some(entry => entry.x === step.x && entry.z === step.z)
      || groups.floor?.some(entry => entry.x === step.x && entry.z === step.z)) return project;
  } else {
    return project;
  }
  return { ...project, completed: [...project.completed, {
    kind: step.kind, x: step.x, z: step.z, id: command.id, slot: pending.slot, at: now, evidence: command.detail,
    ...(materials?.length ? { materialsUsed: materials.map(({ classname, quantity, ground_quantity }) =>
      ({ classname, quantity, fromGround: ground_quantity })) } : {}),
  }] };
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
  if (step.kind === 'floor') {
    return command.action === 'sgc_finish_bs_floor'
      && ['Owned floor is finished', 'Native BS floor upgrade completed'].includes(detail);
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

export function constructionProgress(project) {
  const completed = project?.completed ?? [];
  const headquarters = completed.find(step => step.kind === 'headquarters') ?? null;
  const frames = completed.filter(step => step.kind === 'frame');
  const floors = completed.filter(step => step.kind === 'floor');
  return { headquarters, frames, floors };
}

export function nextSettlementMaterials(project, agents, costs) {
  const { headquarters, frames, floors } = constructionProgress(project);
  const active = agents.filter(agent => agent.live && Array.isArray(agent.inventory));
  const has = (agent, classname) => agent.inventory.some(item => item.classname === classname && item.health > 0);
  const stage = !headquarters ? active.some(agent => has(agent, 'BSBB_Blueprint')) ? 'headquarters' : 'blueprint'
    : frames.length < 4 ? 'frames' : floors.length < 4 ? 'floors' : null;
  const requirements = costs[stage];
  if (!requirements?.length) return null;
  const tool = { headquarters: 'BSBB_Blueprint', frames: 'BSBB_Blueprint', floors: 'Hammer' }[stage];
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
  if (!project || project.pendingPlacement || !request.id || !project.members.includes(request.slot)
    || !['headquarters', 'frame', 'floor'].includes(request.step?.kind)
    || ![request.step.x, request.step.z].every(Number.isFinite)) return project;
  const progress = constructionProgress(project);
  const sameSite = entry => entry.x === request.step.x && entry.z === request.step.z;
  if ((request.step.kind === 'headquarters' && progress.headquarters)
    || (request.step.kind === 'frame' && (!progress.headquarters || progress.frames.length >= 4 || progress.frames.some(sameSite)))
    || (request.step.kind === 'floor' && (!progress.frames.some(sameSite) || progress.floors.some(sameSite)))) return project;
  return { ...project, pendingPlacement: request };
}

export function settleConstructionStep(project, command, now) {
  const pending = project?.pendingPlacement;
  if (!pending || pending.id !== command?.id || !['done', 'failed'].includes(command.status)) return project;
  if (command.status === 'done') {
    const next = recordConstructionReceipt(project, pending, command, now);
    if (next !== project) return { ...next, pendingPlacement: null };
  } else if (!/outside the planned grid|outcome unconfirmed/i.test(command.detail ?? '')) {
    return { ...project, pendingPlacement: null };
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

export function verifyMaterialHandoff(offer, commandId, before, after) {
  const { from, to, resource, quantity } = offer;
  if (!from || !to || from === to || !commandId || !Number.isFinite(quantity) || quantity <= 0) return 'unconfirmed';
  if (before.sender?.slot !== from || before.recipient?.slot !== to
    || after.sender?.slot !== from || after.recipient?.slot !== to) return 'unconfirmed';
  const receipt = after.sender.command;
  if (receipt?.id !== commandId || receipt.action !== 'sgc_transfer_clan_material'
    || receipt.status !== 'done') return 'unconfirmed';
  if (![before.sender, before.recipient, after.sender, after.recipient].every(member =>
    member.live && Array.isArray(member.inventory))) return 'unconfirmed';
  if (!(after.sender.seq > before.sender.seq && after.recipient.seq > before.recipient.seq)) return 'unconfirmed';
  if (!(after.recipient.uptime >= after.sender.uptime)) return 'unconfirmed';
  if (before.recipient.command && before.recipient.command.id !== after.recipient.command?.id) return 'unconfirmed';
  const count = member => member.inventory.filter(item => item.classname === resource)
    .reduce((sum, item) => sum + materialQuantity(item), 0);
  if (count(before.sender) - count(after.sender) !== quantity
    || count(after.recipient) - count(before.recipient) !== quantity) return 'unconfirmed';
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
  if (!actors.every(actor => actor.live && Number.isFinite(actor.seq) && Array.isArray(actor.inventory))) return project;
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
  const sender = pending.afterSender ?? (matchingReceipt(observed?.command) ? observed : null);
  const cmd = sender?.command;
  const withinWindow = materialHandoffOpen(pending, now);
  if (withinWindow && cmd && verifyMaterialHandoff(pending.offer, pending.id, pending.before,
    { sender, recipient: after?.recipient }) === 'confirmed') {
    const existing = project.handoffs ?? [];
    return { ...project, pendingHandoff: null, handoffs: [...existing.slice(-29),
      { ...pending.offer, id: pending.id, at: now, detail: cmd.detail }] };
  }
  if (cmd?.status === 'failed' && !/unconfirmed/i.test(cmd.detail ?? '')) {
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
