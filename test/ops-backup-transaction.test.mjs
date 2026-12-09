import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backupTransaction } from '../tools/ops/backup-transaction.mjs';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'backup-transaction-'));
  const image = `ghcr.io/a/b@sha256:${'a'.repeat(64)}`;
  const ledger = { version: 1, phase: 'committed', sequence: 4, operation: 9, current: image, currentRelease: { image, runId: 20, sequence: 3 } };
  await writeFile(join(directory, 'ledger.json'), JSON.stringify(ledger));
  const calls = [];
  const port = { backupPreflight: async () => { calls.push('preflight'); return true; }, stopAllAndConfirm: async () => { calls.push('stop'); return true; }, startAndSmoke: async c => { assert.equal(c.image, image); calls.push('restart'); return true; } };
  const adapter = { backupWithReceipt: async () => { calls.push('backup'); return 'b'.repeat(64); } };
  const run = () => backupTransaction({ directory, port, adapter, now: () => new Date('2026-01-02T03:04:05Z') });
  const load = async name => JSON.parse(await readFile(join(directory, name), 'utf8'));
  return { directory, ledger, calls, port, adapter, run, load, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
test('backup preserves release ledger and high-water, restarts before recording receipt', async () => {
  const f = await fixture();
  try { const r = await f.run(); assert.equal(r.snapshotId, 'b'.repeat(64)); assert.deepEqual(f.calls, ['preflight', 'stop', 'backup', 'restart']); assert.deepEqual(await f.load('ledger.json'), f.ledger); assert.equal((await f.load('backup-receipt.json')).completedAt, '2026-01-02T03:04:05.000Z'); }
  finally { await f.cleanup(); }
});
test('failed backup restarts same image, restores committed ledger, and keeps old receipt', async () => {
  const f = await fixture();
  try { await writeFile(join(f.directory, 'backup-receipt.json'), '{"old":true}'); f.adapter.backupWithReceipt = async () => { f.calls.push('backup'); throw Error('restic failure'); }; await assert.rejects(f.run(), /restic failure/); assert.deepEqual(f.calls, ['preflight', 'stop', 'backup', 'restart']); assert.deepEqual(await f.load('ledger.json'), f.ledger); assert.deepEqual(await f.load('backup-receipt.json'), { old: true }); }
  finally { await f.cleanup(); }
});
test('uncertain stop or failed restart blocks later deploy and leaves no success receipt', async () => {
  for (const phase of ['stop', 'restart']) {
    const f = await fixture();
    try {
      if (phase === 'stop') f.port.stopAllAndConfirm = async () => false;
      else f.port.startAndSmoke = async () => { throw Error('restart failed'); };
      await assert.rejects(f.run());
      assert.equal((await f.load('ledger.json')).phase, phase === 'stop' ? 'backup_prepared' : 'backup_drained');
      await assert.rejects(f.load('backup-receipt.json'), { code: 'ENOENT' });
      await assert.rejects(f.run(), /committed current release required/);
    } finally { await f.cleanup(); }
  }
});
test('preflight failure leaves committed ledger and never stops the service', async () => {
  const f = await fixture();
  try { f.port.backupPreflight = async () => { throw Error('repository unreachable'); }; await assert.rejects(f.run(), /repository unreachable/); assert.deepEqual(await f.load('ledger.json'), f.ledger); assert.deepEqual(f.calls, []); }
  finally { await f.cleanup(); }
});
test('backup shares the deploy lock and never starts when it is held', async () => {
  const { mkdir } = await import('node:fs/promises');
  const f = await fixture();
  try { await mkdir(join(f.directory, 'deploy.lock')); await assert.rejects(f.run(), { code: 'EEXIST' }); assert.deepEqual(f.calls, []); assert.deepEqual(await f.load('ledger.json'), f.ledger); }
  finally { await f.cleanup(); }
});
