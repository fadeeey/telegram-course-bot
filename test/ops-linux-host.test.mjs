import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLinuxPort, main, validatePermissions, validResticRepository } from '../tools/ops/linux-host.mjs';

test('fixed argv, isolated compose environment, stop and explicit compatibility gate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-port-'));
  try {
    const c = { project: 'telegram-staging', composeFile: '/opt/runtime/compose.yaml', emptyEnvFile: '/etc/runtime/empty', stateDir: '/state', contentDir: '/content', contractFile: '/etc/runtime/contract', secretFile: '/etc/runtime/secret', snapshotDir: dir, minFreeBytes: 1, approvalFile: join(dir, 'approval'), directory: dir, stagingDirectory: dir };
    const calls = [];
    const run = async (exe, args, opts) => { calls.push({ exe, args, opts }); return { stdout: '' }; };
    const p = createLinuxPort({ config: c, environment: 'staging', run });
    const candidate = { runId: 7, digest: `sha256:${'a'.repeat(64)}`, image: `ghcr.io/a/b@sha256:${'a'.repeat(64)}`, sequence: 3 };
    await writeFile(c.approvalFile, JSON.stringify({ version: 1, environment: 'staging', runId: 7, digest: candidate.digest, stateDir: '/state', compatible: true }));
    assert.equal(await p.pullAndCheckSpace(candidate), true);
    assert.equal(await p.stopAllAndConfirm(candidate), true);
    assert.equal(await p.checkSchemaWithoutWrite(candidate), true);
    assert.equal(await p.checkSchemaWithoutWrite({ ...candidate, runId: 8 }), false);
    await p.startAndSmoke(candidate);
    await p.recordStagingEvidence(candidate, 'sandbox');
    await writeFile(join(dir, 'ledger.json'), JSON.stringify({ phase: 'committed', sequence: 3, current: candidate.image }));
    assert.equal(await p.verifyStagingEvidence(candidate), true);
    assert.equal(await p.verifyStagingEvidence({ ...candidate, digest: `sha256:${'b'.repeat(64)}` }), false);
    assert.ok(calls.every(x => x.exe === '/usr/bin/docker' && Array.isArray(x.args)));
    assert.equal(calls[0].opts.env.RUNTIME_IMAGE, candidate.image);
    assert.equal(calls[0].opts.env.SSH_ORIGINAL_COMMAND, undefined);
    assert.ok(calls[0].args.includes('--env-file'));
    const running = createLinuxPort({ config: c, environment: 'staging', run: async () => ({ stdout: 'invalid\n' }) });
    await assert.rejects(running.stopAllAndConfirm(candidate), /invalid container ID/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('rejects unsafe command arguments before accessing configuration', async () => {
  for (const id of ['1;id', '01', '-1', '1\n2', '9007199254740992']) await assert.rejects(main('staging', id), /numeric run ID/);
});

test('offsite backup must restore and verify the exact snapshot before success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-restic-'));
  try {
    const source = join(dir, 'snapshot');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(source);
    await writeFile(join(source, 'snapshot-manifest.json'), JSON.stringify({ version: 1, files: [] }));
    const c = { snapshotDir: dir, resticRepository: 'sftp:backup:/repo', resticPasswordFile: '/etc/password' };
    const calls = [];
    const run = async (exe, args) => {
      calls.push({ exe, args });
      if (args.includes('backup')) return { stdout: JSON.stringify({ message_type: 'status', percent_done: 0.5 }) + '\n' + JSON.stringify({ message_type: 'summary', snapshot_id: 'a'.repeat(64) }) + '\n' };
      const target = args[args.indexOf('--target') + 1];
      const restored = join(target, source.slice(1));
      await mkdir(restored, { recursive: true });
      await writeFile(join(restored, 'snapshot-manifest.json'), JSON.stringify({ version: 1, files: [] }));
      return { stdout: '' };
    };
    const p = createLinuxPort({ config: c, environment: 'staging', run });
    assert.equal(await p.encryptedOffsiteAndVerify(source), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args[calls[1].args.indexOf('restore') + 1], 'a'.repeat(64));
    const bad = createLinuxPort({ config: c, environment: 'staging', run: async () => ({ stdout: '{}\n' }) });
    await assert.rejects(bad.encryptedOffsiteAndVerify(source), /snapshot missing/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('container shutdown rejects crashes, OOM and still-running writers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-drain-'));
  try {
    await writeFile(join(dir, '.runtime.lock'), '');
    const c = { project: 'telegram-staging', composeFile: '/opt/a/compose', stateDir: dir };
    const id = 'a'.repeat(64);
    async function check(state, stillRunning = false) {
      let ps = 0;
      const p = createLinuxPort({ config: c, environment: 'staging', run: async (exe, args) => {
        if (args[0] === 'ps') return { stdout: ++ps === 1 || stillRunning ? id + '\n' : '' };
        if (args[0] === 'inspect') return { stdout: JSON.stringify(state) + '\n' };
        return { stdout: '' };
      } });
      return p.stopAllAndConfirm({ image: 'image' });
    }
    assert.equal(await check({ Status: 'exited', ExitCode: 0, OOMKilled: false }), true);
    assert.equal(await check({ Status: 'exited', ExitCode: 137, OOMKilled: false }), false);
    assert.equal(await check({ Status: 'exited', ExitCode: 0, OOMKilled: true }), false);
    assert.equal(await check({ Status: 'exited', ExitCode: 1, OOMKilled: false }), false);
    assert.equal(await check({ Status: 'exited', ExitCode: 0, OOMKilled: false }, true), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('secret and contract modes permit only intended host and container access', () => {
  const stat = (uid, gid, mode) => ({ uid, gid, mode });
  const permissions = { secret: stat(0,1000,0o440), secretParent: stat(0,0,0o700), contract: stat(0,1000,0o440), githubToken: stat(0,0,0o600), resticPassword: stat(0,0,0o600) };
  assert.doesNotThrow(() => validatePermissions(permissions));
  for (const [key, value] of [['secret', stat(0,0,0o600)], ['secretParent', stat(0,0,0o755)], ['contract', stat(0,0,0o600)], ['githubToken', stat(0,1000,0o640)], ['resticPassword', stat(1,0,0o600)]])
    assert.throws(() => validatePermissions({ ...permissions, [key]: value }));
});

test('sftp path permits ordinary names but rejects line breaks', () => {
  assert.equal(validResticRepository('sftp:backup-host:/backups/telegram-staging'), true);
  assert.equal(validResticRepository('sftp:backup:/repo\nother'), false);
  assert.equal(validResticRepository('sftp:backup:/repo\rother'), false);
});

test('rollback approval binds exact source, target, environment, state and content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rollback-approval-'));
  try {
    const from = `ghcr.io/a/b@sha256:${'a'.repeat(64)}`, to = `ghcr.io/a/b@sha256:${'b'.repeat(64)}`;
    const c = { approvalFile: join(dir, 'approval'), stateDir: '/state', contentDir: '/content', snapshotDir: dir, minFreeBytes: 1, project: 'telegram-production', composeFile: '/opt/compose' };
    const p = createLinuxPort({ config: c, environment: 'production', run: async () => ({ stdout: '' }) });
    const candidate = { image: to, rollbackFrom: from };
    const approval = { version: 1, action: 'rollback', environment: 'production', fromImage: from, toImage: to, stateDir: '/state', contentDir: '/content', compatible: true };
    await writeFile(c.approvalFile, JSON.stringify(approval));
    assert.equal(await p.checkSchemaWithoutWrite(candidate), true);
    for (const change of [{ fromImage: to }, { toImage: from }, { environment: 'staging' }, { stateDir: '/other' }, { contentDir: '/other' }, { compatible: false }]) {
      await writeFile(c.approvalFile, JSON.stringify({ ...approval, ...change }));
      assert.equal(await p.checkSchemaWithoutWrite(candidate), false);
      await assert.rejects(p.pullAndCheckSpace(candidate), /compatibility approval/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
