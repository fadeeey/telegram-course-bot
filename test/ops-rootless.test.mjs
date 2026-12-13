import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRootless } from '../tools/ops/rootless-check.mjs';

const entry = ({ uid = 0, mode = 0o755, type = 'directory' } = {}) => ({ uid, mode, isDirectory: () => type === 'directory', isSocket: () => type === 'socket', isSymbolicLink: () => type === 'symlink' });
function fixture() {
  const calls = [];
  const entries = { '/run': entry(), '/run/user': entry(), '/run/user/1000': entry({ uid: 1000, mode: 0o700 }), '/run/user/1000/docker.sock': entry({ uid: 1000, mode: 0o660, type: 'socket' }) };
  const info = { SecurityOptions: ['name=seccomp', 'name=rootless'], CgroupVersion: '2', CgroupDriver: 'systemd', DockerRootDir: '/home/test/.local/share/docker' };
  return { calls, entries, info, args: { platform: 'linux', uid: 1000, home: '/home/test', stat: async path => { if (!entries[path]) throw Error('missing'); return entries[path]; }, canonical: async path => path, run: async (exe, argv, options) => { calls.push({ exe, argv, options }); return { stdout: argv.includes('info') ? JSON.stringify(info) : '[]' }; } } };
}
test('uses only the process-owned rootless socket and checks external volumes', async () => {
  const f = fixture();
  const result = await checkRootless(f.args);
  assert.equal(result.socket, '/run/user/1000/docker.sock');
  assert.equal(f.calls.length, 4);
  for (const call of f.calls) {
    assert.equal(call.exe, '/usr/bin/docker');
    assert.deepEqual(call.argv.slice(0, 2), ['--host', 'unix:///run/user/1000/docker.sock']);
    assert.equal(call.options.env.DOCKER_HOST, undefined);
    assert.equal(call.options.env.DOCKER_CONTEXT, undefined);
  }
  assert.deepEqual(f.calls.slice(1).map(x => x.argv[4]), ['telegram-staging-state', 'telegram-staging-content', 'telegram-staging-secrets']);
});
test('refuses platform, root, foreign, symlink and unsafe runtime socket before Docker invocation', async () => {
  for (const variant of ['platform', 'root', 'parent', 'directory', 'socket', 'foreign']) {
    const f = fixture();
    if (variant === 'platform') f.args.platform = 'darwin';
    if (variant === 'root') f.args.uid = 0;
    if (variant === 'parent') f.entries['/run/user'] = entry({ type: 'symlink' });
    if (variant === 'directory') f.entries['/run/user/1000'] = entry({ uid: 1000, mode: 0o755 });
    if (variant === 'socket') f.entries['/run/user/1000/docker.sock'] = entry({ uid: 1000, type: 'symlink' });
    if (variant === 'foreign') f.entries['/run/user/1000/docker.sock'] = entry({ uid: 2000, type: 'socket' });
    await assert.rejects(checkRootless(f.args));
    assert.equal(f.calls.length, 0);
  }
});
test('blocks rootful daemon, unsupported cgroup, external data root and missing volume', async () => {
  for (const variant of ['rootful', 'cgroup', 'driver', 'dataroot', 'volume']) {
    const f = fixture();
    if (variant === 'rootful') f.info.SecurityOptions = ['name=seccomp'];
    if (variant === 'cgroup') f.info.CgroupVersion = '1';
    if (variant === 'driver') f.info.CgroupDriver = 'none';
    if (variant === 'dataroot') f.info.DockerRootDir = '/var/lib/docker';
    if (variant === 'volume') { const original = f.args.run; f.args.run = async (...args) => { if (args[1].includes('inspect')) throw Error('volume missing'); return original(...args); }; }
    await assert.rejects(checkRootless(f.args));
  }
});

test('volume helper is offline and copied via exact container id through the user socket', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'rootless-test-'));
  const calls = [], id = 'a'.repeat(64);
  try {
    const port = createRootlessPort({ config: { helperImage: 'fixed' }, environment: 'staging', uid: 1000, home: '/home/test', run: async (exe, args) => {
      calls.push({ exe, args });
      if (args.includes('create')) return { stdout: `${id}\n` };
      if (args.includes('inspect')) return { stdout: JSON.stringify({ Status: 'exited', ExitCode: 0, OOMKilled: false }) };
      return { stdout: '' };
    } });
    const target = join(dir, 'snapshot');
    await port.volumeSnapshot({ destination: target });
    assert.deepEqual(calls.map(x => x.args[2]), ['create', 'start', 'inspect', 'cp', 'rm']);
    for (const call of calls) assert.deepEqual(call.args.slice(0, 2), ['--host', 'unix:///run/user/1000/docker.sock']);
    const create = calls[0].args;
    assert.equal(create[create.indexOf('--network') + 1], 'none');
    assert.equal(create[create.indexOf('--user') + 1], '1000:1000');
    assert.equal(create[create.indexOf('--pull') + 1], 'never');
    assert.ok(create.includes('type=volume,src=telegram-staging-state,dst=/state,readonly'));
    assert.equal(create[create.indexOf('--entrypoint') + 1], '/usr/bin/flock');
    assert.ok(create.includes('/state/.runtime.lock'));
    assert.ok(create.includes('-x'));
    assert.deepEqual(calls[3].args.slice(-2), [`${id}:/tmp/snapshot/.`, target]);
    assert.equal(calls[4].args.at(-1), id);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('production resource probe requires finite effective CPU, memory and pids limits', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  for (const [result, valid] of [['100000 100000\n536870912\n128\n', true], ['max 100000\n536870912\n128\n', false], ['100000 100000\nmax\n128\n', false], ['100000 100000\n536870912\nmax\n', false], ['200000 100000\n536870912\n128\n', false]]) {
    const calls = [];
    const port = createRootlessPort({ config: { helperImage: 'fixed' }, environment: 'production', uid: 1001, home: '/home/prod', run: async (_exe, args) => { calls.push(args); return { stdout: result }; } });
    if (valid) assert.equal(await port.checkProductionResources(), true);
    else await assert.rejects(port.checkProductionResources(), /not enforced/);
    assert.deepEqual(calls[0].slice(0, 2), ['--host', 'unix:///run/user/1001/docker.sock']);
    assert.ok(calls[0].includes('--cpus'));
    assert.ok(calls[0].includes('--memory'));
    assert.ok(calls[0].includes('--pids-limit'));
  }
});

test('snapshot refuses a crashed helper and cleans up the exact container', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const id = 'b'.repeat(64), calls = [];
  const port = createRootlessPort({ config: { helperImage: 'fixed' }, environment: 'staging', uid: 1000, home: '/home/test', run: async (_exe, args) => {
    calls.push(args);
    if (args.includes('create')) return { stdout: id };
    if (args.includes('inspect')) return { stdout: JSON.stringify({ Status: 'exited', ExitCode: 1, OOMKilled: false }) };
    return { stdout: '' };
  } });
  await assert.rejects(port.volumeSnapshot({ destination: '/not-created' }), /helper failed/);
  assert.equal(calls.some(args => args.includes('cp')), false);
  assert.deepEqual(calls.at(-1).slice(-3), ['rm', '-f', id]);
});

test('forced command rejects shell fragments and rollback without invoking Node', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const command of ['', '0', '01', 'rollback', '123;id', '123 456', '-1']) {
    const result = spawnSync('/bin/sh', ['tools/ops/rootless-command.sh'], { env: { HOME: '/nonexistent', SSH_ORIGINAL_COMMAND: command }, encoding: 'utf8' });
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /Expected a positive numeric run ID/);
  }
});

test('backup preflight checks configured user-local restic repository before stopping', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const { tmpdir } = await import('node:os');
  const calls = [];
  const port = createRootlessPort({ config: { resticPath: '/home/test/.local/bin/restic', resticRepository: 'sftp:backup:/test', resticPasswordFile: '/home/test/.config/restic-password', snapshotDir: tmpdir(), minFreeBytes: 1 }, environment: 'staging', uid: 1000, home: '/home/test', run: async (exe, args) => { calls.push({ exe, args }); return { stdout: '[]' }; } });
  assert.equal(await port.backupPreflight(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, '/home/test/.local/bin/restic');
  assert.deepEqual(calls[0].args, ['-r', 'sftp:backup:/test', '--password-file', '/home/test/.config/restic-password', 'snapshots', '--json', '--no-lock']);
});

test('backup rejects a stopped or different running release before repository access', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const id = 'a'.repeat(64), image = `ghcr.io/a/b@sha256:${'b'.repeat(64)}`;
  for (const kind of ['absent', 'wrong']) {
    const calls = [];
    const port = createRootlessPort({ config: {}, environment: 'staging', uid: 1000, home: '/home/test', run: async (_exe, args) => {
      calls.push(args);
      if (args.includes('ps')) return { stdout: kind === 'absent' ? '' : id };
      if (args.includes('inspect')) return { stdout: 'true|"other"' };
      throw Error('unexpected command');
    } });
    await assert.rejects(port.backupPreflight({ image }), /current service|differs/);
    assert.equal(calls.some(args => args.includes('snapshots')), false);
  }
});

test('only the protected account-owned staging repository permits a local restic path', async () => {
  const { checkRootlessRepository } = await import('../tools/ops/rootless-host.mjs');
  assert.equal(typeof checkRootlessRepository, 'function');
  const { mkdtemp, mkdir, rm, symlink, chmod, chown } = await import('node:fs/promises');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(homedir(), '.restic-guard-'));
  const repo = join(home, '.local/share/telegram-runtime/restic-staging');
  const processUid = process.getuid(), uid = processUid === 0 ? 1000 : processUid;
  try {
    await mkdir(repo, { recursive: true, mode: 0o700 }); await chmod(repo, 0o700);
    if (processUid === 0) {
      await assert.rejects(checkRootlessRepository(repo, { environment: 'staging', home, uid: processUid }));
      await chown(repo, uid, -1);
    }
    assert.equal(await checkRootlessRepository(repo, { environment: 'staging', home, uid }), true);
    await assert.rejects(checkRootlessRepository(repo, { environment: 'production', home, uid }));
    await assert.rejects(checkRootlessRepository(join(home, 'elsewhere'), { environment: 'staging', home, uid }));
    assert.equal(await checkRootlessRepository('sftp:backup:/verified', { environment: 'production', home, uid }), true);
    await chmod(repo, 0o755); await assert.rejects(checkRootlessRepository(repo, { environment: 'staging', home, uid })); await chmod(repo, 0o700);
    await assert.rejects(checkRootlessRepository(repo, { environment: 'staging', home, uid: uid + 1 }));
    await rm(repo, { recursive: true }); await symlink(home, repo);
    await assert.rejects(checkRootlessRepository(repo, { environment: 'staging', home, uid }));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('simulated staging evidence cannot authorize production promotion', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'evidence-mode-'));
  const candidate = { runId: 321, digest: 'sha256:' + 'a'.repeat(64), sequence: 4, image: 'ghcr.io/a/b@sha256:' + 'a'.repeat(64) };
  try {
    const port = createRootlessPort({ config: { directory: dir, stagingDirectory: dir }, environment: 'staging', uid: 1000, home: '/home/test' });
    await writeFile(join(dir, 'ledger.json'), JSON.stringify({ phase: 'committed', sequence: candidate.sequence, current: candidate.image }));
    await port.recordStagingEvidence(candidate, 'simulated');
    await assert.rejects(import('node:fs/promises').then(fs => fs.stat(join(dir, 'staging-321.json'))), { code: 'ENOENT' });
    assert.equal(await port.verifyStagingEvidence(candidate), false);
    await port.recordStagingEvidence(candidate, 'sandbox');
    assert.equal(await port.verifyStagingEvidence(candidate), true);
    await rm(join(dir, 'staging-321.json'));
    await writeFile(join(dir, 'staging-321.json'), JSON.stringify({ version: 1, runId: candidate.runId, digest: candidate.digest, sequence: candidate.sequence }));
    assert.equal(await port.verifyStagingEvidence(candidate), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('volume preflight returns the mode attested by its offline helper', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const id = 'a'.repeat(64), calls = [];
  const port = createRootlessPort({ config: { helperImage: 'fixed' }, environment: 'staging', uid: 1000, home: '/home/test', run: async (_exe, args) => {
    calls.push(args);
    if (args.includes('create')) return { stdout: id };
    if (args.includes('start')) return { stdout: JSON.stringify({ paymentMode: 'simulated' }) };
    if (args.includes('inspect')) return { stdout: JSON.stringify({ Status: 'exited', ExitCode: 0, OOMKilled: false }) };
    return { stdout: '' };
  } });
  assert.deepEqual(await port.volumePreflight({ image: 'image', registry: 'registry', environment: 'staging' }), { paymentMode: 'simulated' });
  assert.ok(calls[0].includes('--network')); assert.ok(calls[0].includes('--read-only'));
});

test('local API overlay is explicit staging-only and uses immutable same-repository image', async () => {
  const { localApiSettings } = await import('../tools/ops/rootless-host.mjs');
  const imageRepository = 'ghcr.io/example/bot', image = imageRepository + '@sha256:' + 'a'.repeat(64);
  assert.equal(localApiSettings({ imageRepository }, 'staging'), false);
  assert.equal(localApiSettings({ imageRepository, localApiImage: image }, 'staging'), true);
  assert.throws(() => localApiSettings({ imageRepository, localApiImage: image }, 'production'));
  assert.throws(() => localApiSettings({ imageRepository, localApiImage: imageRepository + ':latest' }, 'staging'));
  assert.throws(() => localApiSettings({ imageRepository, localApiImage: 'ghcr.io/other/bot@sha256:' + 'a'.repeat(64) }, 'staging'));
});

test('offline helper transport must match selected rootless overlay', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const id = 'a'.repeat(64), imageRepository = 'ghcr.io/example/bot', localApiImage = imageRepository + '@sha256:' + 'b'.repeat(64);
  let reported = {};
  const run = async (_exe, args) => {
    if (args.includes('create')) return { stdout: id };
    if (args.includes('start')) return { stdout: JSON.stringify({ paymentMode: 'simulated', ...reported }) };
    if (args.includes('inspect')) return { stdout: JSON.stringify({ Status: 'exited', ExitCode: 0, OOMKilled: false }) };
    return { stdout: '' };
  };
  const local = createRootlessPort({ config: { helperImage: 'fixed', imageRepository, localApiImage }, environment: 'staging', uid: 1000, home: '/home/test', run });
  const cloud = createRootlessPort({ config: { helperImage: 'fixed', imageRepository }, environment: 'staging', uid: 1000, home: '/home/test', run });
  const args = { image: 'image', registry: 'registry', environment: 'staging' };
  await assert.rejects(local.volumePreflight(args), /transport/); reported = { telegramApi: 'local' };
  assert.equal((await local.volumePreflight(args)).telegramApi, 'local'); await assert.rejects(cloud.volumePreflight(args), /transport/);
});

test('local API overlay config shares only read-only media and exposes no host port', async t => {
  const { spawnSync } = await import('node:child_process');
  if (spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status !== 0) return t.skip('Docker Compose unavailable');
  const env = { ...process.env, RUNTIME_IMAGE_REPOSITORY: 'ghcr.io/example/bot', RUNTIME_IMAGE_DIGEST: 'a'.repeat(64), RUNTIME_ENVIRONMENT: 'staging', RUNTIME_LOCAL_API_IMAGE: 'ghcr.io/example/bot@sha256:' + 'b'.repeat(64) };
  const result = spawnSync('docker', ['compose', '--env-file', '/dev/null', '-f', 'compose.runtime-rootless.yaml', '-f', 'compose.runtime-rootless-local-api.yaml', 'config', '--format', 'json'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); const config = JSON.parse(result.stdout), app = config.services.telegram, api = config.services['telegram-bot-api'];
  assert.equal(app.environment.TELEGRAM_LOCAL_API, '1'); assert.equal(api.image, env.RUNTIME_LOCAL_API_IMAGE); assert.equal(api.user, '1000:1000'); assert.equal(api.read_only, true); assert.equal(api.ports, undefined);
  assert.equal(api.logging.driver, 'none');
  const mount = service => service.volumes.find(v => v.target === '/app/course-media');
  assert.equal(mount(app).source, mount(api).source); assert.equal(mount(api).read_only, true);
  assert.equal(api.volumes.some(v => v.target === '/var/lib/telegram-bot'), false);
  assert.equal(app.volumes.some(v => v.target === '/run/api-credentials'), false);
});

test('normal staging preflight selects local overlay and checks its volumes before stopping', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'local-overlay-'));
  try {
    const imageRepository = 'ghcr.io/example/bot', digest = 'sha256:' + 'a'.repeat(64), localApiImage = imageRepository + '@sha256:' + 'b'.repeat(64), candidate = { runId: 7, digest, image: imageRepository + '@' + digest };
    const approvalFile = join(dir, 'approval.json'); await writeFile(approvalFile, JSON.stringify({ version: 1, environment: 'staging', runId: 7, digest, stateDir: 'telegram-staging-state', compatible: true }));
    const calls = [], config = { imageRepository, localApiImage, approvalFile, composeFile: join(dir, 'compose.yaml'), emptyEnvFile: join(dir, 'empty.env'), resticPath: '/fake/restic', resticRepository: 'sftp:backup:/test', resticPasswordFile: '/fake/password', snapshotDir: dir, minFreeBytes: 1 };
    const port = createRootlessPort({ config, environment: 'staging', uid: 1000, home: '/home/test', run: async (exe, args, options) => { calls.push({ exe, args, options }); return { stdout: '[]' }; } });
    assert.equal(await port.pullAndCheckSpace(candidate), true);
    const compose = calls.filter(x => x.args.includes('compose')); assert.equal(compose.length, 2);
    assert.ok(compose.every(x => x.args.some(a => a.endsWith('/compose.runtime-rootless-local-api.yaml')) && x.options.env.RUNTIME_LOCAL_API_IMAGE === localApiImage));
    assert.ok(calls.some(x => x.args.includes('telegram-staging-api-data') && x.args.includes('telegram-staging-api-credentials')));
    assert.equal(calls.some(x => x.args.includes('stop')), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('production project accepts only its exact committed live-test staging evidence', async () => {
  const { createRootlessPort } = await import('../tools/ops/rootless-host.mjs');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'production-evidence-'));
  const candidate = { runId: 321, digest: 'sha256:' + 'a'.repeat(64), sequence: 4, image: 'ghcr.io/a/b@sha256:' + 'a'.repeat(64) };
  try {
    const staging = createRootlessPort({ config: { directory: dir }, environment: 'staging', uid: 1000, home: '/home/test' });
    const production = createRootlessPort({ config: { stagingDirectory: dir, isolationPolicy: 'rootless-project' }, environment: 'production', uid: 1000, home: '/home/test' });
    await writeFile(join(dir, 'ledger.json'), JSON.stringify({ phase: 'committed', sequence: 4, current: candidate.image }));
    await staging.recordStagingEvidence(candidate, 'paykeeper-live-test');
    assert.equal(await production.verifyStagingEvidence(candidate), true);
    for (const altered of [{ ...candidate, runId: 322 }, { ...candidate, digest: 'sha256:' + 'b'.repeat(64) }, { ...candidate, sequence: 5 }, { ...candidate, image: 'ghcr.io/a/b@sha256:' + 'b'.repeat(64) }]) assert.equal(await production.verifyStagingEvidence(altered), false);
    await writeFile(join(dir, 'ledger.json'), JSON.stringify({ phase: 'starting', sequence: 4, current: candidate.image }));
    assert.equal(await production.verifyStagingEvidence(candidate), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('production local API requires the explicit project policy and immutable same-repository image', async () => {
  const { localApiSettings } = await import('../tools/ops/rootless-host.mjs');
  const imageRepository = 'ghcr.io/example/bot', localApiImage = imageRepository + '@sha256:' + 'a'.repeat(64);
  assert.equal(localApiSettings({ imageRepository, localApiImage, isolationPolicy: 'rootless-project' }, 'production'), true);
  assert.throws(() => localApiSettings({ imageRepository, localApiImage }, 'production'));
  assert.throws(() => localApiSettings({ imageRepository, localApiImage: imageRepository + ':latest', isolationPolicy: 'rootless-project' }, 'production'));
});

test('production restic repository must be exact, private and disjoint from staging', async () => {
  const { checkRootlessRepository } = await import('../tools/ops/rootless-host.mjs');
  const { mkdtemp, mkdir, chmod, chown, rm } = await import('node:fs/promises');
  const { homedir } = await import('node:os'); const { join } = await import('node:path');
  const home = await mkdtemp(join(homedir(), '.restic-prod-'));
  const prod = join(home, '.local/share/telegram-runtime/restic-production');
  const processUid = process.getuid(), uid = processUid === 0 ? 1000 : processUid;
  try {
    await mkdir(prod, { recursive: true, mode: 0o700 }); await chmod(prod, 0o700);
    if (processUid === 0) {
      await assert.rejects(checkRootlessRepository(prod, { environment: 'production', uid: processUid, home }));
      await chown(prod, uid, -1);
    }
    assert.equal(await checkRootlessRepository(prod, { environment: 'production', uid, home }), true);
    await assert.rejects(checkRootlessRepository(prod, { environment: 'staging', uid, home }));
    await assert.rejects(checkRootlessRepository(prod + '-other', { environment: 'production', uid, home }));
    await chmod(prod, 0o755); await assert.rejects(checkRootlessRepository(prod, { environment: 'production', uid, home }));
  } finally { await rm(home, { recursive: true, force: true }); }
});
