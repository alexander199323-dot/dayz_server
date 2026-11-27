import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { observerJsonCache } from './sgc_observer_cache.mjs';

test('reuses unchanged JSON and follows replacement and deletion notifications', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sgc-observer-cache-'));
  const source = join(root, 'latest.json');
  const replacement = join(root, 'next.json');
  const cache = observerJsonCache(pathToFileURL(root + sep), 10000);
  t.after(async () => {
    cache.close();
    for (const file of [source, replacement]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(root);
  });

  assert.equal(await cache.read('latest.json'), null);
  const until = async expected => {
    const timeout = performance.now() + 1800;
    while (performance.now() < timeout) {
      const value = await cache.read('latest.json');
      if ((value?.revision ?? null) === expected) return value;
      await delay(20);
    }
    assert.fail('The observer did not receive a file change notification.');
  };
  await writeFile(source, '\uFEFF{"revision":1}');
  await until(1);
  const pending = cache.read('latest.json');
  assert.equal(cache.read('latest.json'), pending);
  assert.equal((await pending).revision, 1);
  await writeFile(replacement, '{"revision":2}');
  await rename(replacement, source);
  assert.equal((await until(2)).revision, 2);
  await unlink(source);
  assert.equal(await until(null), null);
});

test('refreshes files without notifications and retries partial JSON immediately', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sgc-observer-fallback-'));
  const missing = join(root, 'late');
  const file = join(missing, 'memory.json');
  const cache = observerJsonCache(pathToFileURL(missing + sep), 40);
  t.after(async () => {
    cache.close();
    await unlink(file);
    await rmdir(missing);
    await rmdir(root);
  });

  assert.equal(await cache.read('memory.json'), null);
  await mkdir(missing);
  await writeFile(file, '{"revision":1}');
  await delay(60);
  assert.equal((await cache.read('memory.json')).revision, 1);
  await writeFile(file, '{"revision":');
  await delay(60);
  assert.equal(await cache.read('memory.json'), null);
  await writeFile(file, '{"revision":2}');
  assert.equal((await cache.read('memory.json')).revision, 2);
});
