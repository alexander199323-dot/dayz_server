import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const slots = ['viktor', 'birgit', 'hanna',
  ...Array.from({ length: 27 }, (_, index) => 'sgcworld' + String(index + 1).padStart(2, '0'))];
const groupLimit = 64 * 1024;
const memberLimit = 1024 * 1024;
const inventoryLocationBytes = new Map([
  [2, 8], [3, 16], [4, 0], [5, 16], // Attachment, cargo, hands, proxy cargo.
]);

export function readGroupHeader(buffer) {
  // Expansion eAIGroup version 1 serializes the vector as a length and three floats.
  if (buffer.length < 40 || buffer.readInt32LE(0) !== 1 || buffer.readInt32LE(4) !== 3) return null;
  for (const offset of [8, 12, 16]) {
    if (!Number.isFinite(buffer.readFloatLE(offset))) return null;
  }
  const nameLength = buffer.readInt32LE(24);
  if (nameLength < 0 || nameLength > buffer.length - 40) return null;
  const countOffset = 28 + nameLength;
  if (buffer.readInt32LE(countOffset) !== 1) return null;
  const memberId = buffer.readInt32LE(countOffset + 4);
  const roamingCount = buffer.readInt32LE(countOffset + 8);
  if (memberId <= 0 || roamingCount < 0 || countOffset + 12 + roamingCount * 4 !== buffer.length) return null;
  return { memberId };
}

async function readArchiveBytes(path, limit) {
  const before = await lstat(path);
  if (!before.isFile() || before.size > limit) return null;
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(before.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const after = await lstat(path);
    if (bytesRead !== bytes.length || !after.isFile() || after.ino !== before.ino
        || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null;
    return bytes;
  } finally {
    await handle.close();
  }
}

function readClassName(buffer, offset) {
  if (offset > buffer.length - 4) return null;
  const length = buffer.readInt32LE(offset);
  const end = offset + 4 + length;
  if (length < 0 || length > 128 || end > buffer.length) return null;
  const className = buffer.toString('utf8', offset + 4, end);
  if (className && !/^[A-Za-z0-9_]+$/.test(className)) return null;
  return { className, end };
}

export function readMemberIndex(buffer) {
  // The pinned Entity Storage v13 header stores the class string after two words.
  if (!buffer || buffer.length < 13 || buffer.readInt32LE(0) !== 13) return null;
  const body = readClassName(buffer, 8);
  if (!body || !/^eAI_Survivor[FM]_[A-Za-z0-9_]+$/.test(body.className)) return null;
  // A ground root stores the location enum followed by position and orientation vectors.
  const indexStart = body.end + 36;
  if (indexStart > buffer.length - 4 || buffer.readInt32LE(body.end) !== 1
      || buffer.readInt32LE(body.end + 4) !== 3 || buffer.readInt32LE(body.end + 20) !== 3) return null;
  const itemCount = buffer.readInt32LE(indexStart);
  let offset = indexStart + 4;
  if (itemCount < 0 || itemCount > Math.floor((buffer.length - offset) / 4)) return null;
  const classes = new Set();
  for (let index = 0; index < itemCount; index++) {
    const item = readClassName(buffer, offset);
    if (!item) return null;
    offset = item.end;
    if (!item.className) continue; // Expansion records a blank entry for locked inventory slots.
    if (offset > buffer.length - 4) return null;
    const bytes = inventoryLocationBytes.get(buffer.readInt32LE(offset));
    if (bytes === undefined || offset + 4 + bytes > buffer.length) return null;
    offset += 4 + bytes;
    classes.add(item.className);
  }
  // The root store data starts with the engine save version. Native loading checks the rest.
  if (offset > buffer.length - 4 || buffer.readInt32LE(offset) <= 0) return null;
  return { bodyClass: body.className, classes };
}

async function inspectSlot(root, slot) {
  const directory = join(root, 'SGC_' + slot);
  try {
    if (!(await lstat(directory)).isDirectory()) return { slot, status: 'unreadable_directory' };
  } catch (error) {
    if (error.code === 'ENOENT') return { slot, status: 'missing_directory' };
    throw error;
  }
  try {
    const group = await readArchiveBytes(join(directory, 'group.bin'), groupLimit);
    const header = group && readGroupHeader(group);
    if (!header) return { slot, status: 'invalid_group_header' };
    const memberFile = header.memberId + '.bin';
    const members = (await readdir(directory)).filter(name => /^\d+\.bin$/i.test(name));
    if (members.length !== 1 || members[0] !== memberFile) return { slot, status: 'member_file_mismatch' };
    const bytes = await readArchiveBytes(join(directory, memberFile), memberLimit);
    const index = readMemberIndex(bytes);
    if (!index) return { slot, status: 'invalid_member_index' };
    for (const className of index.classes) {
      const path = join(directory, String(header.memberId), className + '.bin');
      try {
        const file = await lstat(path);
        if (file.isFile() && file.size > 0) continue;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return { slot, status: 'inventory_file_missing', bodyClass: index.bodyClass };
    }
    return { slot, status: 'index_matches', bodyClass: index.bodyClass };
  } catch (error) {
    if (error.code === 'ENOENT') return { slot, status: 'archive_incomplete' };
    throw error;
  }
}

export async function inspectArchiveRoot(root) {
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected an Expansion AI archive directory.');
  const rows = [];
  const counts = {};
  for (const slot of slots) {
    const row = await inspectSlot(root, slot);
    counts[row.status] = (counts[row.status] ?? 0) + 1;
    rows.push(row);
  }
  return { counts, slots: rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const roots = process.argv.slice(2);
  if (!roots.length) throw new Error('Usage: node tools/sgc_archive_census.mjs <expansion/ai directory> [other archive directory...]');
  const reports = [];
  for (const root of roots) reports.push({ root, ...await inspectArchiveRoot(root) });
  console.log(JSON.stringify({ reports }, null, 2));
}
