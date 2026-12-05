import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { snapshot, verifySnapshot } from '../tools/ops/snapshot.mjs';

test('offline synthetic snapshot checks database and offset integrity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops-snapshot-'));
  try {
    const state = join(root, 'state'), target = join(root, 'backup'); await mkdir(state);
    const db = new DatabaseSync(join(state, 'data.sqlite')); db.exec('CREATE TABLE t(v); INSERT INTO t VALUES (1)'); db.close();
    await writeFile(join(state, 'offset.json'), '{"offset":42}');
    assert.equal(await snapshot({ source: state, destination: target }), 2);
    assert.equal(await verifySnapshot(target), 2);
    await writeFile(join(target, 'offset.json'), 'altered');
    await assert.rejects(verifySnapshot(target), /hash mismatch/);
    await assert.rejects(snapshot({ source: state, destination: join(state, 'inside') }));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('synthetic restore copies verified SQLite, offset and media manifest to fresh temporary directory', async () => {
  const { restoreRehearsal } = await import('../tools/ops/snapshot-cli.mjs');
  const { readFile } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'ops-restore-')); let restored;
  try {
    const state = join(root, 'state'), target = join(root, 'backup'); await mkdir(state);
    const db = new DatabaseSync(join(state, 'data.sqlite')); db.exec('CREATE TABLE t(v); INSERT INTO t VALUES (42)'); db.close();
    await writeFile(join(state, 'offset.json'), '{"offset":42}');
    await writeFile(join(state, 'content-manifest.json'), '{"media":"synthetic"}');
    await snapshot({ source: state, destination: target });
    restored = await restoreRehearsal(target);
    assert.notEqual(restored, target);
    assert.equal(await verifySnapshot(restored), 3);
    assert.equal(await readFile(join(restored, 'offset.json'), 'utf8'), '{"offset":42}');
    const copy = new DatabaseSync(join(restored, 'data.sqlite'), {readOnly: true});
    try { assert.equal(copy.prepare('SELECT v FROM t').get().v, 42); } finally { copy.close(); }
    await writeFile(join(restored, 'content-manifest.json'), 'tampered');
    await assert.rejects(verifySnapshot(restored), /hash mismatch/);
    await writeFile(join(target, 'offset.json'), 'tampered');
    await assert.rejects(restoreRehearsal(target), /hash mismatch/);
  } finally { if (restored) await rm(restored, { recursive:true, force:true }); await rm(root,{recursive:true,force:true}); }
});
