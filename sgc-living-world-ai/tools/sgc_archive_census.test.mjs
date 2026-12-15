import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectArchiveRoot, readGroupHeader } from './sgc_archive_census.mjs';

function groupBytes() {
  const group = Buffer.alloc(40);
  group.writeInt32LE(1, 0);
  group.writeInt32LE(3, 4);
  group.writeInt32LE(1, 28);
  group.writeInt32LE(7, 32);
  return group;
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

test('classifies intact headers, a wrong member ID and an incomplete archive independently', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sgc-archive-census-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bodyClass = 'eAI_SurvivorF_Maria';
  const member = Buffer.alloc(13 + bodyClass.length);
  member.writeInt32LE(13, 0);
  member.writeInt32LE(bodyClass.length, 8);
  member.write(bodyClass, 12);
  for (const [slot, group, fileName] of [
    ['viktor', groupBytes(), '7.bin'],
    ['birgit', groupBytes(), '8.bin'],
    ['hanna', null, '7.bin'],
    ['sgcworld11', groupBytes().subarray(0, 36), '7.bin'],
  ]) {
    const path = join(root, 'SGC_' + slot);
    await mkdir(path);
    if (group) await writeFile(join(path, 'group.bin'), group);
    await writeFile(join(path, fileName), member);
  }
  const report = await inspectArchiveRoot(root);
  assert.equal(report.slots.length, 30);
  assert.deepEqual(report.counts, { headers_match: 1, member_file_mismatch: 1, archive_incomplete: 1,
    missing_directory: 26, invalid_group_header: 1 });
  assert.deepEqual(report.slots[0], { slot: 'viktor', status: 'headers_match', bodyClass });
});
