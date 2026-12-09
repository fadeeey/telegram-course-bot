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

test('snapshot restores WAL-backed learning state and durable Telegram inbox without verifier sidecars', async () => {
  const { openLearningStore } = await import('../src/learning/store.mjs');
  const { openUpdateQueue } = await import('../src/telegram-update-queue.mjs');
  const { restoreRehearsal } = await import('../tools/ops/snapshot-cli.mjs');
  const { readdir, chmod } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'integration-snapshot-')); let restored, learning;
  try {
    const state = join(root, 'state'), target = join(root, 'backup'); await mkdir(state);
    const inbox = openUpdateQueue(join(state, 'telegram-updates-123.sqlite'), 123);
    inbox.accept([{ update_id: 41, message: { chat: { id: 99, type: 'private' }, text: 'synthetic' } }]); inbox.close();
    // Keep a quiescent connection open to preserve committed WAL frames; no writer runs during snapshot.
    learning = openLearningStore(join(state, 'learning.sqlite'), { secret: 'synthetic' }); learning.observe({ id: 99 });
    await writeFile(join(state, 'telegram-offset.json'), '{"offset":42}');
    await chmod(state, 0o555);
    await snapshot({ source: state, destination: target });
    assert.equal(await verifySnapshot(target), 3);
    assert.ok(!(await readdir(target)).some(x => /-(?:wal|shm)$/.test(x)));
    restored = await restoreRehearsal(target);
    const inboxCopy = openUpdateQueue(join(restored, 'telegram-updates-123.sqlite'), 123);
    assert.equal(inboxCopy.offset(), 42); assert.equal(inboxCopy.count(), 1); inboxCopy.close();
    const copy = new DatabaseSync(join(restored, 'learning.sqlite'), { readOnly: true });
    try { assert.equal(copy.prepare('SELECT id FROM accounts WHERE id=99').get().id, 99); } finally { copy.close(); }
    await writeFile(join(target, 'learning.sqlite-wal'), 'untrusted');
    await assert.rejects(verifySnapshot(target), /unexpected snapshot file/);
    assert.ok((await readdir(target)).includes('learning.sqlite-wal'));
  } finally { if (learning) learning.close(); await chmod(join(root, 'state'), 0o700).catch(() => {}); if (restored) await rm(restored, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
});

test('closed WAL-mode source on a read-only directory can be snapshotted without changing source', async () => {
  const { readdir, chmod } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'snapshot-wal-closed-'));
  try {
    const state = join(root, 'state'), target = join(root, 'backup'); await mkdir(state);
    const db = new DatabaseSync(join(state, 'learning.sqlite')); db.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(value); INSERT INTO items VALUES(42)'); db.close();
    const before = await readdir(state); assert.deepEqual(before, ['learning.sqlite']);
    await chmod(state, 0o555);
    await snapshot({ source: state, destination: target });
    assert.deepEqual(await readdir(state), before);
    assert.equal(await verifySnapshot(target), 1);
    const copy = new DatabaseSync(join(target, 'learning.sqlite'), { readOnly: true });
    try { assert.equal(copy.prepare('SELECT value FROM items').get().value, 42); } finally { copy.close(); }
    assert.deepEqual((await readdir(target)).sort(), ['learning.sqlite', 'snapshot-manifest.json']);
  } finally { await chmod(join(root, 'state'), 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }); }
});

test('verification of a standalone WAL-mode archive is read-only and rejects foreign sidecars', async () => {
  const { createHash } = await import('node:crypto');
  const { readFile, readdir } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'snapshot-wal-verify-'));
  try {
    const path = join(root, 'legacy.sqlite'); const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(value); INSERT INTO items VALUES(7)'); db.close();
    const digest = createHash('sha256').update(await readFile(path)).digest('hex');
    await writeFile(join(root, 'snapshot-manifest.json'), JSON.stringify({ version: 1, files: [{ path: 'legacy.sqlite', sha256: digest, sqlite: true }] }));
    assert.equal(await verifySnapshot(root), 1);
    assert.deepEqual((await readdir(root)).sort(), ['legacy.sqlite', 'snapshot-manifest.json']);
    await writeFile(path + '-shm', 'not-an-archive-entry');
    await assert.rejects(verifySnapshot(root), /unexpected snapshot file/);
    assert.equal(await readFile(path + '-shm', 'utf8'), 'not-an-archive-entry');
  } finally { await rm(root, { recursive: true, force: true }); }
});
