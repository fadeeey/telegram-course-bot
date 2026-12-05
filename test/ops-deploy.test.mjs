import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deployTransaction } from '../tools/ops/deploy-transaction.mjs';

test('transaction records verified staging release and blocks stale and ambiguous attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-deploy-'));
  try {
    const calls = [];
    const candidate = { runId: 10, sequence: 1, image: `ghcr.io/a/b@sha256:${'a'.repeat(64)}`, compatibility: 'verified' };
    const adapter = { fetchTrustedCandidate: async () => candidate };
    for (const name of ['preflight', 'stopAllAndConfirm', 'backupAndVerify', 'checkSchemaWithoutWrite', 'startAndSmoke', 'recordStagingEvidence']) adapter[name] = async () => { calls.push(name); return true; };
    const args = { directory, environment: 'staging', request: { runId: 10 }, adapter };
    assert.equal((await deployTransaction(args)).sequence, 1);
    assert.deepEqual(calls, ['preflight', 'stopAllAndConfirm', 'backupAndVerify', 'checkSchemaWithoutWrite', 'startAndSmoke', 'recordStagingEvidence']);
    await assert.rejects(deployTransaction(args), /not eligible/);
    candidate.sequence = 2; adapter.backupAndVerify = async () => false;
    await assert.rejects(deployTransaction(args), /backup not verified/);
    assert.equal(JSON.parse(await readFile(join(directory, 'ledger.json'))).phase, 'drained');
    await assert.rejects(deployTransaction(args), /reconciliation required/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rollback uses only recorded prior release, requires compatibility and preserves high-water mark', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-rollback-'));
  try {
    const image = n => `ghcr.io/a/b@sha256:${n.repeat(64)}`;
    let candidate = { runId: 10, sequence: 1, image: image('a'), compatibility: 'verified' };
    let allow = true, backups = 0;
    const adapter = { fetchTrustedCandidate: async () => candidate, preflight: async c => { if (c.rollbackFrom && !allow) throw Error('approval required'); }, verifyStaging: async () => true, stopAllAndConfirm: async () => true, backupAndVerify: async () => { backups++; return true; }, checkSchemaWithoutWrite: async () => true, startAndSmoke: async () => true, recordStagingEvidence: async () => true };
    const deploy = request => deployTransaction({ directory, environment: 'production', request, adapter });
    await assert.rejects(deploy({ rollback: true }), /no trusted previous/);
    await deploy({ runId: 10 });
    candidate = { runId: 20, sequence: 2, image: image('b'), compatibility: 'verified' };
    await deploy({ runId: 20 });
    await assert.rejects(deploy({ rollback: true, image: image('c') }), /invalid request/);
    allow = false;
    await assert.rejects(deploy({ rollback: true }), /approval required/);
    allow = true;
    const result = await deploy({ rollback: true });
    assert.equal(result.image, image('a'));
    assert.equal(result.sequence, 2);
    assert.equal(backups, 3);
    const ledger = JSON.parse(await readFile(join(directory, 'ledger.json')));
    assert.equal(ledger.sequence, 2);
    assert.equal(ledger.action, 'rollback');
    assert.equal(ledger.currentRelease.runId, 10);
    await assert.rejects(deploy({ runId: 20 }), /not eligible/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rollback stops after failed backup and requires reconciliation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-rollback-failure-'));
  try {
    const image = n => `ghcr.io/a/b@sha256:${n.repeat(64)}`;
    let candidate = { runId: 1, sequence: 1, image: image('a'), compatibility: 'verified' }, failBackup = false, starts = 0;
    const adapter = { fetchTrustedCandidate: async () => candidate, preflight: async () => true, stopAllAndConfirm: async () => true, backupAndVerify: async () => !failBackup, checkSchemaWithoutWrite: async () => true, startAndSmoke: async () => { starts++; return true; }, recordStagingEvidence: async () => true };
    const deploy = request => deployTransaction({ directory, environment: 'staging', request, adapter });
    await deploy({ runId: 1 });
    candidate = { runId: 2, sequence: 2, image: image('b'), compatibility: 'verified' };
    await deploy({ runId: 2 });
    failBackup = true;
    await assert.rejects(deploy({ rollback: true }), /backup not verified/);
    assert.equal(starts, 2);
    const ledger = JSON.parse(await readFile(join(directory, 'ledger.json')));
    assert.equal(ledger.phase, 'drained');
    assert.equal(ledger.sequence, 2);
    await assert.rejects(deploy({ rollback: true }), /reconciliation required/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
