// Registry entries describe shipped bridge capabilities. A recipe still needs
// a successful authoritative receipt before output can be credited.
export const resourceRecipes = [
  {
    id: 'saw_planks',
    outputs: ['WoodenPlank'],
    consumes: [{ alternatives: ['WoodenLog'], quantity: 1 }],
    tools: [{ alternatives: ['Hacksaw', 'HandSaw'], quantity: 1, countItems: true }],
    requiredCapability: 'nativeCarriedSaw',
    command: 'sgc_saw_planks',
    groundOutput: { classname: 'WoodenPlank', quantity: 4 },
    toolWear: 7,
    cost: 2,
  },
  {
    id: 'unpack_nails',
    outputs: ['Nail', 'Paper'],
    consumes: [{ alternatives: ['NailBox'], quantity: 1, countItems: true }],
    tools: [],
    requiredCapability: 'nativeResourceBox',
    command: 'sgc_unpack_resource_box',
    text: 'NailBox',
    receiptOutput: { classname: 'Nail', quantity: 70 },
    cost: 3,
  },
  {
    id: 'harvest_logs',
    outputs: ['WoodenLog'],
    consumes: [],
    tools: [{ alternatives: ['WoodAxe', 'FirefighterAxe', 'Hatchet'], quantity: 1, countItems: true }],
    requiredCapability: 'nativeTreeHarvest',
    requiredObservation: 'reachableLogTree',
    command: 'sgc_harvest_local_logs',
    groundOutput: { classname: 'WoodenLog' },
    cost: 4,
  },
  {
    id: 'saw_plank_pile',
    outputs: ['WoodenPlank'],
    consumes: [],
    tools: [{ alternatives: ['Hacksaw', 'HandSaw'], quantity: 1, countItems: true }],
    requiredCapability: 'nativePlankPile',
    requiredObservation: 'reachablePlankPile',
    command: 'sgc_salvage_local_planks',
    groundOutput: { classname: 'WoodenPlank', quantity: 3 },
    cost: 2,
  },
];

function availableQuantity(inventory, requirement) {
  return inventory
    .filter(item => item.health > 0 && requirement.alternatives.includes(item.classname))
    .reduce((sum, item) => sum + (requirement.countItems ? 1 : Math.max(0, item.quantity ?? 1)), 0);
}

export function acquisitionOptions(resource, inventory, context, recipes = resourceRecipes) {
  return recipes.filter(recipe => recipe.outputs.includes(resource)).map(recipe => {
    const missing = [...recipe.consumes, ...recipe.tools].flatMap(requirement => {
      const quantity = requirement.quantity - availableQuantity(inventory, requirement);
      return quantity > 0 ? [{ alternatives: requirement.alternatives, quantity }] : [];
    });
    const enabled = !recipe.requiredCapability || context.capabilities?.includes(recipe.requiredCapability);
    return {
      id: recipe.id, missing,
      command: enabled && context.onFoot && !context.fighting && missing.length === 0
        && (!recipe.requiredObservation || context.observed?.includes(recipe.requiredObservation)) ? recipe.command : null,
      requiredObservation: recipe.requiredObservation,
      text: recipe.text,
      groundOutput: recipe.groundOutput,
      receiptOutput: recipe.receiptOutput,
      enabled, cost: recipe.cost + missing.reduce((sum, need) => sum + need.quantity, 0),
    };
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.cost - b.cost);
}

export function acquisitionChain(resource, inventory, context, recipes = resourceRecipes, visited = []) {
  if (visited.includes(resource) || visited.length >= 4) return [];
  return acquisitionOptions(resource, inventory, context, recipes).filter(option => option.enabled).map(option => ({
    ...option,
    acquire: option.missing.map(requirement => ({
      ...requirement,
      methods: requirement.alternatives.flatMap(classname =>
        acquisitionChain(classname, inventory, context, recipes, [...visited, resource])),
    })),
  }));
}

export function chooseResourceBox(missing, nearby, inventory, position, cooldowns, context, now) {
  const resource = ['Paper', 'Nail'].find(item => missing.includes(item) && item !== context.looseResource);
  if (!resource || context.bleeding || context.fighting || !context.onFoot
    || now < (context.retryAt ?? 0)) return null;
  const [recipe] = acquisitionOptions(resource, inventory, context);
  if (recipe?.command) return { action: recipe.command, text: recipe.text, resource, receiptOutput: recipe.receiptOutput };
  if (resource === 'Nail' && !recipe?.enabled) return null;
  if (recipe?.enabled) {
    nearby = nearby.filter(item => item.classname === recipe.text);
    inventory = inventory.filter(item => item.classname === recipe.text);
  }
  const box = nearbyResourceBox(nearby, inventory, position, cooldowns, now);
  return box ? { action: 'pickup', text: box.classname } : null;
}

export function chooseLocalRecipeStep(resource, nearby, inventory, position, cooldowns, context, now) {
  if (!context.onFoot || context.fighting || context.bleeding || now < (context.retryAt ?? 0)
    || context.looseResource === resource || !Number.isFinite(position?.y)) return null;
  function nextStep(options) {
    const methods = options.filter(method => method.groundOutput && (!method.requiredObservation
      || context.observed?.includes(method.requiredObservation) || context.sources?.[method.requiredObservation]));
    if (!methods.length) return null;
    const ready = methods.find(method => method.command && now >= (context.recipeCooldowns?.get(method.command) ?? 0));
    if (ready) {
      const source = context.sources?.[ready.requiredObservation];
      return source ? { action: ready.command, x: source.x, z: source.z } : { action: ready.command };
    }
    const inputs = methods.flatMap(method => method.acquire);
    const alternatives = new Set(inputs.flatMap(input => input.alternatives));
    const observed = nearby.filter(item => item.kind === 'item' && alternatives.has(item.classname)
      && item.distance <= 6 && Math.abs(item.y - position.y) <= 1.2
      && now >= (cooldowns?.get(item.classname) ?? 0)).sort((a, b) => a.distance - b.distance)[0];
    return observed ? { action: 'pickup', text: observed.classname }
      : nextStep(inputs.flatMap(input => input.methods));
  }
  return nextStep(acquisitionChain(resource, inventory, context));
}

export function recipeOutputPickup(command, nearby, position, cooldowns, now) {
  if (command?.status !== 'done' || !Number.isFinite(position?.y)) return null;
  const output = resourceRecipes.find(recipe => recipe.command === command.action)?.groundOutput;
  if (!output || now < (cooldowns?.get(output.classname) ?? 0)) return null;
  return nearby.some(item => item.kind === 'item' && item.classname === output.classname
    && item.distance <= 6 && Math.abs(item.y - position.y) <= 1.2)
    ? { action: 'pickup', text: output.classname } : null;
}

export function expeditionResources(missing, nominalLoot, capabilities, inventory = []) {
  return missing.filter(resource => nominalLoot.get(resource) !== 0 || resourceRecipes.some(recipe => {
    if (!recipe.outputs.includes(resource) || !capabilities.includes(recipe.requiredCapability)) return false;
    if (recipe.requiredObservation === 'reachablePlankPile') return true;
    if (!recipe.consumes.length || recipe.requiredObservation) return false;
    const needed = [...recipe.consumes, ...recipe.tools]
      .filter(requirement => availableQuantity(inventory, requirement) < requirement.quantity);
    return needed.length > 0 && needed.every(requirement =>
      requirement.alternatives.some(classname => nominalLoot.get(classname) > 0));
  }));
}

export function resourceBoxObservation(slot, snapshot, box, output) {
  return {
    slot,
    seq: snapshot.seq,
    live: Boolean(snapshot.npc.alive),
    command: snapshot.command,
    inventory: snapshot.inventory.filter(item => item.classname === box || item.classname === output)
      .map(({ classname, quantity }) => ({ classname, quantity })),
  };
}

export function verifyResourceBoxOutcome(before, after, commandId, box, output, quantity) {
  if (!before?.live || !after?.live || before.slot !== after.slot || !commandId
    || !(after.seq > before.seq) || !Number.isFinite(quantity) || quantity <= 0) return false;
  const receipt = after.command;
  if (receipt?.id !== commandId || receipt.action !== 'sgc_unpack_resource_box' || receipt.status !== 'done') return false;
  if (!Array.isArray(before.inventory) || !Array.isArray(after.inventory)) return false;
  const boxes = snapshot => snapshot.inventory.filter(item => item.classname === box).length;
  const outputCount = snapshot => snapshot.inventory.filter(item => item.classname === output)
    .reduce((sum, item) => sum + item.quantity, 0);
  return boxes(before) - boxes(after) === 1 && outputCount(after) - outputCount(before) === quantity;
}

export function nearbyResourceBox(nearby, inventory, position, cooldowns, now) {
  const supported = item => item.classname === 'NailBox' || /^AmmoBox_/.test(item.classname);
  if (!Number.isFinite(position?.y) || inventory.some(item => supported(item) && item.health > 0)) return null;
  return nearby.filter(item => item.kind === 'item' && supported(item) && item.distance <= 6
    && Number.isFinite(item.y) && Math.abs(item.y - position.y) <= 1.2
    && now >= (cooldowns?.get(item.classname) ?? 0))
    .sort((a, b) => Number(b.classname === 'NailBox') - Number(a.classname === 'NailBox') || a.distance - b.distance)[0] ?? null;
}
