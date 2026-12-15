import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const slots = ['viktor', 'birgit', 'hanna',
  ...Array.from({ length: 27 }, (_, index) => 'sgcworld' + String(index + 1).padStart(2, '0'))];
const groupLimit = 64 * 1024;
const memberHeaderLimit = 256;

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

async function readArchiveBytes(path, limit, wholeFile = false) {
  const before = await lstat(path);
  if (!before.isFile() || (wholeFile && before.size > limit)) return null;
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(limit, before.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const after = await lstat(path);
    if (bytesRead !== bytes.length || !after.isFile() || after.ino !== before.ino
        || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null;
    return bytes;
  } finally {
    await handle.close();
  }
}

function readBodyClass(buffer) {
  // The pinned Entity Storage v13 header stores the class string after two words.
  if (!buffer || buffer.length < 13 || buffer.readInt32LE(0) !== 13) return null;
  const end = 12 + buffer.readInt32LE(8);
  if (end <= 12 || end >= buffer.length) return null;
  const name = buffer.toString('utf8', 12, end);
  return /^eAI_Survivor[FM]_[A-Za-z0-9_]+$/.test(name) ? name : null;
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
    const group = await readArchiveBytes(join(directory, 'group.bin'), groupLimit, true);
    const header = group && readGroupHeader(group);
    if (!header) return { slot, status: 'invalid_group_header' };
    const memberFile = header.memberId + '.bin';
    const members = (await readdir(directory)).filter(name => /^\d+\.bin$/i.test(name));
    if (members.length !== 1 || members[0] !== memberFile) return { slot, status: 'member_file_mismatch' };
    const bytes = await readArchiveBytes(join(directory, memberFile), memberHeaderLimit);
    const bodyClass = readBodyClass(bytes);
    if (!bodyClass) return { slot, status: 'invalid_member_header' };
    return { slot, status: 'headers_match', bodyClass };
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
