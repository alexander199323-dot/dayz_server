import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../../', import.meta.url));
const expansion = resolve(server, 'mpmissions/empty.deerisle/expansion');
const profile = resolve(server, 'profiles/ExpansionMod');

async function json(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

export async function loadTraderDirectory() {
  const marketDirectory = resolve(profile, 'Market');
  const traderDirectory = resolve(profile, 'Traders');
  const [map, zone, settings, traderFiles, categoryFiles] = await Promise.all([
    readFile(resolve(expansion, 'traders/traders.map'), 'utf8'),
    json(resolve(expansion, 'traderzones/World.json')),
    json(resolve(expansion, 'settings/MarketSettings.json')),
    readdir(traderDirectory),
    readdir(marketDirectory),
  ]);
  if (!settings.MarketSystemEnabled) return [];
  const jsonFiles = files => new Map(files.filter(name => /\.json$/i.test(name))
    .map(name => [name.slice(0, -5).toLowerCase(), name]));
  const traderNames = jsonFiles(traderFiles);
  const categories = jsonFiles(categoryFiles);
  const spawns = [];
  for (const line of map.split(/\r?\n/)) {
    const [descriptor, xyz] = line.trim().split('|');
    if (!/^ExpansionTrader[^.]+\.[\w-]+$/i.test(descriptor) || !xyz) continue;
    const id = descriptor.slice(descriptor.indexOf('.') + 1);
    const position = xyz.trim().split(/\s+/).map(Number);
    if (position.length === 3 && position.every(Number.isFinite)) {
      spawns.push({ id, x: position[0], y: position[1], z: position[2] });
    }
  }

  const itemsByCategory = new Map(await Promise.all([...categories].map(async ([key, name]) => [
    key, (await json(resolve(marketDirectory, name))).Items ?? [],
  ])));
  const marketItems = new Map();
  for (const items of itemsByCategory.values()) {
    for (const entry of items) {
      if (entry.ClassName) marketItems.set(entry.ClassName.toLowerCase(), entry);
    }
  }

  const result = [];
  for (const id of new Set(spawns.map(spawn => spawn.id))) {
    const file = traderNames.get(id.toLowerCase());
    if (!file) continue;
    const trader = await json(resolve(traderDirectory, file));
    const items = new Map();
    for (const category of trader.Categories ?? []) {
      const [name, mode = '1'] = category.split(':');
      for (const entry of itemsByCategory.get(name.toLowerCase()) ?? []) {
        if (entry.ClassName) items.set(entry.ClassName.toLowerCase(), Number(mode));
      }
    }
    for (const [name, mode] of Object.entries(trader.Items ?? {})) items.set(name.toLowerCase(), Number(mode));

    for (const position of spawns.filter(spawn => spawn.id === id)) {
      result.push({
        ...position,
        currency: trader.Currencies?.length ? trader.Currencies : settings.Currencies,
        requiredFaction: trader.RequiredFaction,
        requiredQuest: trader.RequiredCompletedQuestID,
        minReputation: trader.MinRequiredReputation,
        items: [...items].filter(([name, mode]) => marketItems.has(name) && (mode === 0 || mode === 1))
          .map(([name, mode]) => {
            const entry = marketItems.get(name);
            return {
              name,
              canSell: mode === 1,
              minPrice: entry.MinPriceThreshold,
              maxPrice: entry.MaxPriceThreshold,
              savedWorldStock: zone.Stock?.[name] ?? null,
            };
          }),
      });
    }
  }
  return result;
}

export function sellersFor(directory, item, from) {
  const name = item.toLowerCase();
  return directory.flatMap(trader => {
    const offer = trader.items.find(entry => entry.name === name);
    if (!offer) return [];
    const { items, ...details } = trader;
    return [{ ...details, ...offer, distance: Math.round(Math.hypot(trader.x - from.x, trader.z - from.z)) }];
  }).sort((a, b) => a.distance - b.distance);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = await loadTraderDirectory();
  const items = process.argv.slice(2);
  const wanted = items.length ? items : ['Hacksaw', 'HandSaw', 'Hatchet', 'Nail', 'WoodenPlank', 'WoodenCrate', 'MMG_Crate04_Olive', 'Hatchback_02'];
  const from = { x: 3880.17, z: 6791.46 };
  console.log(JSON.stringify({ configuredTraderSpawns: directory.length, offers: Object.fromEntries(wanted.map(item => [item, sellersFor(directory, item, from).slice(0, 2)])) }, null, 2));
}
