import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectArchiveRoot, readGroupHeader, readMemberIndex } from './sgc_archive_census.mjs';

function groupBytes() {
  const group = Buffer.alloc(40);
  group.writeInt32LE(1, 0);
  group.writeInt32LE(3, 4);
  group.writeInt32LE(1, 28);
  group.writeInt32LE(7, 32);
  return group;
}

function memberBytes(bodyClass, heldItem = '') {
  const bodyEnd = 12 + bodyClass.length;
  const inventory = Buffer.alloc(heldItem ? 8 + heldItem.length : 0);
  if (heldItem) {
    inventory.writeInt32LE(heldItem.length, 0);
    inventory.write(heldItem, 4);
    inventory.writeInt32LE(4, 4 + heldItem.length);
  }
  const member = Buffer.alloc(bodyEnd + 44 + inventory.length);
  member.writeInt32LE(13, 0);
  member.writeInt32LE(bodyClass.length, 8);
  member.write(bodyClass, 12);
  member.writeInt32LE(1, bodyEnd);
  member.writeInt32LE(3, bodyEnd + 4);
  member.writeInt32LE(3, bodyEnd + 20);
  member.writeInt32LE(heldItem ? 1 : 0, bodyEnd + 36);
  inventory.copy(member, bodyEnd + 40);
  member.writeInt32LE(160, member.length - 4);
  return member;
}

test('rejects a truncated group record and unexpected additional members', () => {
  const group = groupBytes();
  assert.deepEqual(readGroupHeader(group), { memberId: 7 });
  assert.equal(readGroupHeader(group.subarray(0, 36)), null);
  group.writeInt32LE(1, 36);
  assert.equal(readGroupHeader(group), null);
  group.writeInt32LE(0, 36);
  group.writeInt32LE(2, 28);
  assert.equal(readGroupHeader(group), null);
});

test('requires the complete top-level inventory index and following engine save version', () => {
  const member = memberBytes('eAI_SurvivorF_Maria', 'Apple');
  assert.deepEqual([...readMemberIndex(member).classes], ['Apple']);
  assert.equal(readMemberIndex(member.subarray(0, member.length - 4)), null);
  assert.equal(readMemberIndex(member.subarray(0, member.length - 10)), null);
});

test('classifies intact indexes, inventory gaps and incomplete archives independently', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sgc-archive-census-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bodyClass = 'eAI_SurvivorF_Maria';
  const member = memberBytes(bodyClass);
  for (const [slot, group, fileName] of [
    ['viktor', groupBytes(), '7.bin'],
    ['birgit', groupBytes(), '8.bin'],
    ['hanna', null, '7.bin'],
    ['sgcworld11', groupBytes().subarray(0, 36), '7.bin'],
    ['sgcworld12', groupBytes(), '7.bin'],
  ]) {
    const path = join(root, 'SGC_' + slot);
    await mkdir(path);
    if (group) await writeFile(join(path, 'group.bin'), group);
    await writeFile(join(path, fileName), slot === 'sgcworld12' ? memberBytes(bodyClass, 'Apple') : member);
  }
  const report = await inspectArchiveRoot(root);
  assert.equal(report.slots.length, 30);
  assert.deepEqual(report.counts, { index_matches: 1, member_file_mismatch: 1, archive_incomplete: 1,
    missing_directory: 25, invalid_group_header: 1, inventory_file_missing: 1 });
  assert.deepEqual(report.slots[0], { slot: 'viktor', status: 'index_matches', bodyClass });
});
