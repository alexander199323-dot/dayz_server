const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const key = point => point.x + ':' + point.z;
const revisitAfter = 30 * 60 * 1000;
const routeRetention = 86400000;
const sharedRouteRetention = 30 * 60 * 1000;
const routeReceiptRetention = 24;

function navigationFailureKind(detail) {
  if (typeof detail !== 'string') return null;
  if (detail.startsWith('No dry, clear ground near the planned waypoint')) return 'clearance';
  return /^45s ohne Fortschritt|^Timeout nach 600s/.test(detail) ? 'stalled' : null;
}

export function shouldCountGoalPlanFailure(action, detail) {
  return action !== 'move_to' || navigationFailureKind(detail) === null;
}

function routeKey(origin, waypoint) {
  return [Math.round(origin.x / 16), Math.round(origin.z / 16),
    Math.round(waypoint.x / 4), Math.round(waypoint.z / 4)].join(':');
}

function expeditionNavigationOutcome(pending, receipt, npc) {
  const site = pending?.site;
  if (!pending?.id || pending.id !== receipt?.id || pending.goal !== 'seek_base_material' || site?.action !== 'move_to'
    || receipt.action !== 'move_to' || !npc?.alive || !npc.spawned || npc.unconscious || npc.fighting || npc.in_vehicle || npc.bleeding
    || ![site.x, site.z, npc.pos_x, npc.pos_z].every(Number.isFinite)) return null;
  if (receipt.status === 'done' && distance({ x: npc.pos_x, z: npc.pos_z }, site) <= 3) return 'arrived';
  return receipt.status === 'failed' ? navigationFailureKind(receipt.detail) : null;
}

export function recordExpeditionRoute(records, pending, receipt, npc, now) {
  const outcome = expeditionNavigationOutcome(pending, receipt, npc);
  const { routeOrigin, site } = pending ?? {};
  if (!outcome || ![routeOrigin?.x, routeOrigin?.z].every(Number.isFinite)) return records;
  const arrived = outcome === 'arrived';
  const route = routeKey(routeOrigin, site);
  const recent = (Array.isArray(records) ? records : []).filter(record => validRouteRecord(record, now));
  if (recent.some(record => record.lastReceipt === receipt.id || record.receiptIds?.includes(receipt.id))) return records;
  const prior = recent.find(record => record.key === route);
  const receiptIds = [
    ...(prior?.receiptIds ?? (prior?.lastReceipt ? [prior.lastReceipt] : [])),
    receipt.id,
  ];
  return [...recent.filter(record => record.key !== route).slice(-23), {
    key: route, at: now, lastReceipt: receipt.id, wins: Math.min(8, (prior?.wins ?? 0) + Number(arrived)),
    losses: Math.min(8, (prior?.losses ?? 0) + Number(!arrived)),
    lastOutcome: outcome, observedTeam: npc.sgc_team, receiptIds: [...new Set(receiptIds)].slice(-routeReceiptRetention),
  }];
}

function validRouteRecord(record, now) {
  return record && Number.isFinite(record.at) && record.at <= now && now - record.at < routeRetention
    && Number.isInteger(record.wins) && record.wins >= 0 && record.wins <= 8
    && Number.isInteger(record.losses) && record.losses >= 0 && record.losses <= 8
    && (record.receiptIds === undefined || (Array.isArray(record.receiptIds)
      && record.receiptIds.length <= routeReceiptRetention
      && record.receiptIds.every(id => typeof id === 'string' && id.length > 0)));
}

export function sharedExpeditionRouteWarnings(members, team, now) {
  const routes = new Map();
  if (!team) return new Set();
  for (const member of members) {
    if (!member.slot || member.team !== team || !Array.isArray(member.expeditionRoutes)) continue;
    for (const record of member.expeditionRoutes.slice(-24)) {
      if (!validRouteRecord(record, now) || now - record.at >= sharedRouteRetention || record.observedTeam !== team
        || !['clearance', 'stalled'].includes(record.lastOutcome) || !record.key || !record.lastReceipt) continue;
      const witnesses = routes.get(record.key) ?? new Map();
      witnesses.set(member.slot, record.lastReceipt);
      routes.set(record.key, witnesses);
    }
  }
  return new Set([...routes].filter(([, witnesses]) => new Set(witnesses.values()).size >= 2).map(([route]) => route));
}

export function routeLeg(origin, destination, range) {
  const stride = Math.min(1, range / Math.max(1, distance(origin, destination)));
  return { x: origin.x + (destination.x - origin.x) * stride, y: 0,
    z: origin.z + (destination.z - origin.z) * stride };
}

export function fieldRouteStrides(avoidance, origin, range, now) {
  // Several blocked destinations at the same stride can leave the actor in place.
  let blockedAtRange = 0;
  for (const point of avoidance ?? []) {
    if (point?.kind !== 'clearance' || point.exteriorWork || !(point.until > now)
        || ![point.x, point.z, point.origin?.x, point.origin?.z].every(Number.isFinite)
        || distance(point.origin, origin) > 12 || Math.abs(distance(point, origin) - range) > range * 0.18) continue;
    if (++blockedAtRange === 2) return [range * 0.6, range * 0.35, range];
  }
  return [range];
}

export function constructionRouteWaypoint(origin, destination, avoidance, now, range = 750) {
  if (![origin?.x, origin?.z, destination?.x, destination?.z, now, range].every(Number.isFinite) || range <= 0) return null;
  const dx = destination.x - origin.x;
  const dz = destination.z - origin.z;
  const remaining = Math.hypot(dx, dz);
  if (remaining <= 1) return { x: destination.x, y: 0, z: destination.z };
  const directionX = dx / remaining;
  const directionZ = dz / remaining;
  const recoveryOffset = Math.min(range * 0.45, Math.max(18, remaining * 0.75));
  const offsets = [0, 0.12, -0.12, 0.24, -0.24, 0.44, -0.44]
    .map(ratio => Math.sign(ratio) * Math.min(range * 0.45, remaining * Math.abs(ratio)));
  for (const candidate of [recoveryOffset, 18, 36, 54]) {
    const offset = Math.min(range * 0.45, candidate);
    if (offset > 0 && !offsets.includes(offset) && !offsets.includes(-offset)) offsets.push(offset, -offset);
  }
  for (const offset of offsets) {
    const leg = Math.min(remaining, Math.sqrt(Math.max(0, range * range - offset * offset)));
    const waypoint = {
      x: origin.x + directionX * leg - directionZ * offset,
      y: 0,
      z: origin.z + directionZ * leg + directionX * offset,
    };
    if (waypointAvailable(avoidance, origin, waypoint, now)) return waypoint;
  }
  return null;
}

export function exteriorWorkWaypoint(edge, host, avoidance, now) {
  const { x, z, outward } = edge ?? {};
  if (![x, z, outward?.x, outward?.z, host?.x, host?.z].every(Number.isFinite)) return null;
  for (const [out, side] of [[0.8, 0], [0.65, 0.6], [0.65, -0.6], [0.5, 0]]) {
    const waypoint = {
      x: x + out * outward.x + side * outward.z,
      y: 0,
      z: z + out * outward.z - side * outward.x,
      exteriorWork: true,
    };
    if (distance(host, waypoint) <= 2.98 && !(avoidance ?? []).some(point =>
      point.exteriorWork && point.until > now && distance(point, waypoint) <= 0.15)) return waypoint;
  }
  return null;
}

export function rememberWaypointFailure(records, origin, waypoint, detail, profile, now) {
  if (typeof detail !== 'string' || ![origin?.x, origin?.z, waypoint?.x, waypoint?.z].every(Number.isFinite)) return records;
  const kind = navigationFailureKind(detail);
  if (!kind) return records;

  const cautious = (profile?.traits.caution ?? 50) >= 70;
  const personaRetention = (7 - (profile?.riskTolerance ?? 3) + (cautious ? 2 : 0)) * 60000;
  const retention = kind === 'stalled' ? Math.max(5 * 60000, personaRetention) : personaRetention;
  const exteriorWork = waypoint.exteriorWork === true;
  const duplicates = point => point.kind === kind && Boolean(point.exteriorWork) === exteriorWork
    && distance(point, waypoint) <= (exteriorWork ? 0.15 : 6)
    && (kind === 'clearance' || (point.origin && distance(point.origin, origin) <= 35));
  return [...(records ?? []).filter(point => point.until > now && !duplicates(point)).slice(-31), {
    kind, x: waypoint.x, z: waypoint.z, origin: { x: origin.x, z: origin.z },
    until: now + retention, detail, ...(exteriorWork && { exteriorWork }),
  }];
}

export function waypointAvailable(records, origin, waypoint, now) {
  return !(records ?? []).some(point => {
    if (point.exteriorWork || !(point.until > now)) return false;
    if (point.kind === 'clearance') return distance(point, waypoint) <= 18;
    return point.kind === 'stalled' && point.origin && distance(point.origin, origin) <= 35
      && distance(point, waypoint) <= 9;
  });
}

export function materialExpedition(previous, missing) {
  const objective = [...new Set(missing)].sort().join(',');
  if (previous?.objective === objective && previous.checked) return previous;
  const checked = (previous?.checked ?? []).filter(entry => ['blocked', 'unreachable_for_expedition'].includes(entry.outcome));
  return { objective, site: null, checked, failures: previous?.failures ?? {} };
}

function remember(expedition, point, kind, outcome, now, duration = revisitAfter) {
  expedition.checked = expedition.checked.filter(entry => entry.key !== point || entry.kind !== kind).slice(-99);
  expedition.checked.push({ key: point, kind, outcome, at: now, until: now + duration });
}

export function nextExpeditionStep(expedition, origin, sites, buildings, now, avoidance, routes, sharedWarnings) {
  expedition.checked = expedition.checked.filter(entry => now < (entry.until ?? entry.at + revisitAfter));
  const checked = (point, kind) => expedition.checked.some(entry => entry.kind === kind && entry.key === key(point));
  const experience = Array.isArray(routes) && new Map(routes
    .filter(record => validRouteRecord(record, now)).map(record => [record.key, record]));
  const nearest = (candidates, waypointFor) => {
    let best = null;
    let bestScore = Infinity;
    for (const point of candidates) {
      const route = (experience || sharedWarnings?.size) && routeKey(origin, waypointFor(point));
      const observed = experience && experience.get(route);
      const credit = observed?.wins >= 2 ? Math.min(6, Math.max(0, observed.wins - observed.losses * 2) * 2) : 0;
      const score = distance(origin, point) - credit + (credit === 0 && sharedWarnings?.has(route) ? 3 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = point;
      }
    }
    return best;
  };
  const canApproach = site => distance(origin, site) <= 70
    || waypointAvailable(avoidance, origin, routeLeg(origin, site, 80), now);
  if (expedition.site && !canApproach(expedition.site)) expedition.site = null;
  if (!expedition.site) {
    const boxSupplies = expedition.objective.split(',').some(resource => resource === 'Paper' || resource === 'Nail');
    // Deer Isle spawns nail boxes in urban and industrial loot pools.
    // Loose paper has zero nominal spawns in the mission's types.xml.
    const siteKinds = boxSupplies ? ['InfectedCity', 'InfectedVillage', 'InfectedIndustrial'] : ['InfectedIndustrial'];
    const approach = site => routeLeg(origin, site, 80);
    expedition.site = nearest(sites.filter(site => siteKinds.includes(site.kind) && !checked(site, 'area') && canApproach(site)),
      approach);
  }
  if (!expedition.site) return null;
  const site = expedition.site;
  if (distance(origin, site) <= 70) {
    const unchecked = buildings.filter(point => distance(point, site) < 115
      && distance(point, origin) >= 8 && !checked(point, 'building'));
    const approach = point => routeLeg(origin, point, distance(origin, point) - 6);
    const building = nearest(unchecked.filter(point => waypointAvailable(avoidance, origin, approach(point), now)), approach);
    if (building) {
      return { ...approach(building), searchKey: key(building) };
    }
    if (unchecked.length) return null;
    remember(expedition, key(site), 'area', 'surveyed', now);
    expedition.site = null;
    return null;
  }
  return routeLeg(origin, site, 80);
}

export function recordExpeditionStep(expedition, pending, receipt, npc, now, profile) {
  if (!expedition?.site) return null;
  const outcome = expeditionNavigationOutcome(pending, receipt, npc);
  if (!outcome) return null;
  const { searchKey } = pending;
  if (outcome !== 'arrived') {
    const point = searchKey || key(expedition.site);
    expedition.failures ??= {};
    const previous = expedition.failures[point];
    const count = previous && now - previous.at < 86400000 ? previous.count + 1 : 1;
    expedition.failures = Object.fromEntries(Object.entries(expedition.failures)
      .filter(([candidate, record]) => candidate !== point && now - record.at < 86400000).slice(-99));
    expedition.failures[point] = { count, at: now };
    const tolerance = profile?.riskTolerance ?? 3;
    const cautious = (profile?.traits.caution ?? 50) >= 70;
    const rejected = count >= (tolerance >= 4 && !cautious ? 3 : 2);
    remember(expedition, point, searchKey ? 'building' : 'area',
      rejected ? 'unreachable_for_expedition' : 'blocked', now,
      rejected ? 86400000 : (20 - tolerance * 2 + (cautious ? 10 : 0)) * 60000);
    if (!searchKey) expedition.site = null;
    return outcome;
  }
  if (searchKey) {
    remember(expedition, searchKey, 'building', 'approached', now);
  }
  return outcome;
}
