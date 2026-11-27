const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const key = point => point.x + ':' + point.z;
const revisitAfter = 30 * 60 * 1000;

export function routeLeg(origin, destination, range) {
  const stride = Math.min(1, range / Math.max(1, distance(origin, destination)));
  return { x: origin.x + (destination.x - origin.x) * stride, y: 0,
    z: origin.z + (destination.z - origin.z) * stride };
}

export function rememberWaypointFailure(records, origin, waypoint, detail, profile, now) {
  if (typeof detail !== 'string' || ![origin?.x, origin?.z, waypoint?.x, waypoint?.z].every(Number.isFinite)) return records;
  let kind;
  if (detail.startsWith('No dry, clear ground near the planned waypoint')) kind = 'clearance';
  else if (/^45s ohne Fortschritt|^Timeout nach 600s/.test(detail)) kind = 'stalled';
  else return records;

  const cautious = (profile?.traits.caution ?? 50) >= 70;
  const retention = (7 - (profile?.riskTolerance ?? 3) + (cautious ? 2 : 0)) * 60000;
  const duplicates = point => point.kind === kind && distance(point, waypoint) <= 6
    && (kind === 'clearance' || (point.origin && distance(point.origin, origin) <= 35));
  return [...(records ?? []).filter(point => point.until > now && !duplicates(point)).slice(-31), {
    kind, x: waypoint.x, z: waypoint.z, origin: { x: origin.x, z: origin.z },
    until: now + retention, detail,
  }];
}

export function waypointAvailable(records, origin, waypoint, now) {
  return !(records ?? []).some(point => {
    if (!(point.until > now)) return false;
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

export function nextExpeditionStep(expedition, origin, sites, buildings, now, avoidance) {
  expedition.checked = expedition.checked.filter(entry => now < (entry.until ?? entry.at + revisitAfter));
  const checked = (point, kind) => expedition.checked.some(entry => entry.kind === kind && entry.key === key(point));
  const nearest = candidates => candidates.reduce((best, point) =>
    !best || distance(origin, point) < distance(origin, best) ? point : best, null);
  const canApproach = site => distance(origin, site) <= 70
    || waypointAvailable(avoidance, origin, routeLeg(origin, site, 80), now);
  if (expedition.site && !canApproach(expedition.site)) expedition.site = null;
  if (!expedition.site) {
    const boxSupplies = expedition.objective.split(',').some(resource => resource === 'Paper' || resource === 'Nail');
    // Deer Isle spawns nail boxes in urban and industrial loot pools.
    // Loose paper has zero nominal spawns in the mission's types.xml.
    const siteKinds = boxSupplies ? ['InfectedCity', 'InfectedVillage', 'InfectedIndustrial'] : ['InfectedIndustrial'];
    expedition.site = nearest(sites.filter(site => siteKinds.includes(site.kind) && !checked(site, 'area') && canApproach(site)));
  }
  if (!expedition.site) return null;
  const site = expedition.site;
  if (distance(origin, site) <= 70) {
    const unchecked = buildings.filter(point => distance(point, site) < 115
      && distance(point, origin) >= 8 && !checked(point, 'building'));
    const approach = point => routeLeg(origin, point, distance(origin, point) - 6);
    const building = nearest(unchecked.filter(point => waypointAvailable(avoidance, origin, approach(point), now)));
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

export function recordExpeditionStep(expedition, searchKey, status, now, profile) {
  if (!expedition?.site || !['done', 'failed'].includes(status)) return;
  if (status === 'failed') {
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
    return;
  }
  if (searchKey) {
    remember(expedition, searchKey, 'building', 'approached', now);
  }
}
