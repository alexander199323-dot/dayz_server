import { readFile } from 'node:fs/promises';

const registry = JSON.parse(await readFile(new URL('../arena/sgc-agent-registry.json', import.meta.url), 'utf8'));
if (registry.version !== 1) throw new Error('Unsupported SGC agent registry version');

export function agentProfile(slot) {
  return Object.hasOwn(registry.profiles, slot) ? registry.profiles[slot] : null;
}
