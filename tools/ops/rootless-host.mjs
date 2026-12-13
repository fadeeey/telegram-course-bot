import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, mkdir, writeFile, mkdtemp, rm, statfs, access } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { createHostAdapter } from './host-adapter.mjs';
import { deployTransaction } from './deploy-transaction.mjs';
import { backupTransaction } from './backup-transaction.mjs';
import { verifySnapshot } from './snapshot.mjs';
import { checkRootless } from './rootless-check.mjs';
import { validResticRepository } from './linux-host.mjs';

const execFile = promisify(execFileCallback);
const installed = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
async function protectedPath(path, uid, directory = false) {
  if (!isAbsolute(path) || resolve(path) !== path) throw Error('path must be absolute and canonical');
  let p = path;
  while (true) {
    const s = await lstat(p);
    if (s.isSymbolicLink() || ![0, uid].includes(s.uid) || (s.mode & 0o022)) throw Error(`unprotected path: ${p}`);
    if (p === path && (directory ? !s.isDirectory() : !s.isFile())) throw Error('wrong path type');
    if (p === '/') break;
    p = dirname(p);
  }
}
export async function checkRootlessRepository(value, { environment, uid, home }) {
  if (!['staging', 'production'].includes(environment)) throw Error('invalid environment');
  if (validResticRepository(value)) return true;
  if (!['staging', 'production'].includes(environment) || !Number.isInteger(uid) || uid < 1 || typeof home !== 'string' || !isAbsolute(home) || resolve(home) !== home || value !== join(home, `.local/share/telegram-runtime/restic-${environment}`)) throw Error('invalid rootless restic repository');
  await protectedPath(value, uid, true);
  const entry = await lstat(value);
  if (entry.uid !== uid || (entry.mode & 0o7777) !== 0o700) throw Error('local repository must be private and account-owned');
  return true;
}
export function localApiSettings(config, environment) {
  if (config.localApiImage === undefined) return false;
  if (!(environment === 'staging' || (environment === 'production' && config.isolationPolicy === 'rootless-project')) || typeof config.imageRepository !== 'string' || !/^ghcr\.io\/[a-z0-9._/-]+$/.test(config.imageRepository) || typeof config.localApiImage !== 'string' || !config.localApiImage.startsWith(config.imageRepository + '@sha256:') || !/^[a-f0-9]{64}$/.test(config.localApiImage.slice((config.imageRepository + '@sha256:').length))) throw Error('invalid local Telegram API image');
  return true;
}
export async function loadRootlessConfig(environment, { uid, home }) {
  if (!['staging', 'production'].includes(environment) || !Number.isInteger(uid) || uid < 1) throw Error('invalid account or environment');
  const path = join(home, '.config/telegram-runtime', `${environment}.json`);
  await protectedPath(path, uid);
  const c = JSON.parse(await readFile(path, 'utf8'));
  const projectPolicy = environment === 'production' && c.isolationPolicy === 'rootless-project' && c.backupPolicy === 'encrypted-local';
  if (environment === 'production' && c.isolationPolicy !== undefined && !projectPolicy) throw Error('invalid isolation or backup policy');
  if (projectPolicy) {
    const expected = { directory: '.local/state/telegram-runtime/production', snapshotDir: '.local/state/telegram-runtime/production-snapshots', stagingDirectory: '.local/state/telegram-runtime/staging', resticRepository: '.local/share/telegram-runtime/restic-production', resticPasswordFile: '.config/telegram-runtime/restic-production-password', approvalFile: '.config/telegram-runtime/production-approval.json', composeFile: '.local/lib/telegram-runtime/compose.runtime-rootless.yaml', emptyEnvFile: '.config/telegram-runtime/empty.env', githubTokenFile: '.config/telegram-runtime/github-token' };
    for (const [key, suffix] of Object.entries(expected)) if (c[key] !== join(home, suffix)) throw Error(`invalid ${key} for production project`);
  }
  if (c.uid !== uid || (environment === 'production' && !projectPolicy && (!Number.isInteger(c.stagingUid) || c.stagingUid < 1 || c.stagingUid === uid))) throw Error('separate environment account required');
  if (c.project !== `telegram-${environment}` || (!/^ghcr\.io\/[a-z0-9._/-]+$/.test(c.imageRepository || '') || !new RegExp(`^${c.imageRepository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@sha256:[a-f0-9]{64}$`).test(c.helperImage || '')) || !Number.isSafeInteger(c.minFreeBytes) || c.minFreeBytes < 1) throw Error('invalid rootless configuration');
  if (localApiSettings(c, environment)) await protectedPath(join(installed, 'compose.runtime-rootless-local-api.yaml'), uid);
  if (environment === 'production' && !projectPolicy && !validResticRepository(c.resticRepository)) throw Error('legacy production requires offsite repository');
  await checkRootlessRepository(c.resticRepository, { environment, uid, home });
  if (c.resticPath !== join(home, '.local/bin/restic')) throw Error('invalid restic executable path');
  for (const key of ['composeFile', 'emptyEnvFile', 'githubTokenFile', 'resticPasswordFile', 'approvalFile', 'resticPath']) await protectedPath(c[key], uid);
  await access(c.resticPath, constants.X_OK);
  for (const key of ['directory', 'snapshotDir', 'stagingDirectory']) await protectedPath(c[key], uid, true);
  for (const file of ['tools/ops/rootless-helper.mjs', 'tools/ops/preflight.mjs', 'tools/ops/snapshot.mjs', 'src/runtime/live-test.mjs', ...(projectPolicy ? ['src/runtime/live.mjs'] : [])]) await protectedPath(join(installed, file), uid);
  if (projectPolicy && (!/^[a-f0-9]{64}$/.test(c.liveValidatorSha256 || '') || createHash('sha256').update(await readFile(join(installed, 'src/runtime/live.mjs'))).digest('hex') !== c.liveValidatorSha256)) throw Error('live validator hash mismatch');
  if ((await readFile(c.emptyEnvFile, 'utf8')).trim()) throw Error('compose env file must be empty');
  for (const key of ['githubTokenFile', 'resticPasswordFile', ...(projectPolicy ? ['approvalFile'] : [])]) if (((await lstat(c[key])).mode & 0o077) !== 0) throw Error('credential permissions invalid');
  return c;
}
export function createRootlessPort({ config: c, environment, uid, home, run = execFile }) {
  const project = `telegram-${environment}`, socket = `/run/user/${uid}/docker.sock`, localApi = localApiSettings(c, environment);
  const baseEnv = { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C', DOCKER_CONFIG: join(home, '.docker') };
  const call = (exe, args, env = baseEnv) => run(exe, args, { env, timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
  const docker = args => call('/usr/bin/docker', ['--host', `unix://${socket}`, ...args]);
  const compose = (candidate, args) => call('/usr/bin/docker', ['--host', `unix://${socket}`, 'compose', '-p', project, '--project-directory', dirname(c.composeFile), '--env-file', c.emptyEnvFile, '-f', c.composeFile, ...(localApi ? ['-f', join(installed, 'compose.runtime-rootless-local-api.yaml')] : []), ...args], { ...baseEnv, RUNTIME_IMAGE_REPOSITORY: c.imageRepository, RUNTIME_IMAGE_DIGEST: candidate.digest.slice(7), RUNTIME_ENVIRONMENT: environment, RUNTIME_CPUS: environment === 'production' ? '1' : '0', ...(localApi ? { RUNTIME_LOCAL_API_IMAGE: c.localApiImage } : {}) });
  const restic = args => call(c.resticPath, ['-r', c.resticRepository, '--password-file', c.resticPasswordFile, ...args]);
  const volume = type => `telegram-${environment}-${type}`;
  const approved = (a, candidate) => candidate.rollbackFrom
    ? a.version === 1 && a.action === 'rollback' && a.environment === environment && a.fromImage === candidate.rollbackFrom && a.toImage === candidate.image && a.stateDir === volume('state') && a.contentDir === volume('content') && a.compatible === true
    : a.version === 1 && a.environment === environment && a.runId === candidate.runId && a.digest === candidate.digest && a.stateDir === volume('state') && (c.isolationPolicy !== 'rootless-project' || a.contentDir === volume('content')) && a.compatible === true;
  const helper = async (operation, args, mounts, destination) => {
    const result = await docker(['create', '--pull', 'never', '--network', 'none', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '256m', '--pids-limit', '64', ...(operation === 'preflight' ? ['--read-only'] : []), '--entrypoint', operation === 'snapshot' ? '/usr/bin/flock' : 'node', '--label', `com.docker.compose.project=${project}`, ...['rootless-helper.mjs', 'preflight.mjs', 'snapshot.mjs'].flatMap(file => ['--mount', `type=bind,src=${join(installed, 'tools/ops', file)},dst=/helpers/${file},readonly`]), ...['--mount', `type=bind,src=${join(installed, 'src/runtime/live-test.mjs')},dst=/src/runtime/live-test.mjs,readonly`], ...(environment === 'production' && c.isolationPolicy === 'rootless-project' ? ['--mount', `type=bind,src=${join(installed, 'src/runtime/live.mjs')},dst=/src/runtime/live.mjs,readonly`] : []), ...mounts, c.helperImage, ...(operation === 'snapshot' ? ['-n', '-x', '/state/.runtime.lock', 'node'] : []), '/helpers/rootless-helper.mjs', operation, ...args]);
    const id = result.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('invalid helper container ID');
    try {
      const started = await docker(['start', '-a', id]);
      const state = JSON.parse((await docker(['inspect', '--format', '{{json .State}}', id])).stdout);
      if (state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) throw Error('helper failed');
      if (destination) { await mkdir(destination, { mode: 0o700 }); await docker(['cp', `${id}:/tmp/snapshot/.`, destination]); }
      return started.stdout;
    } finally { await docker(['rm', '-f', id]); }
  };
  return {
    async checkProductionResources() {
      const { stdout } = await docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--cpus', '1', '--memory', '536870912', '--pids-limit', '128', '--label', `com.docker.compose.project=${project}`, '--entrypoint', '/bin/cat', c.helperImage, '/sys/fs/cgroup/cpu.max', '/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/pids.max']);
      const [cpu, memory, pids, ...extra] = stdout.trim().split('\n');
      const m = /^(\d+) (\d+)$/.exec(cpu || '');
      if (extra.length || !m || Number(m[1]) <= 0 || Number(m[1]) > Number(m[2]) || !/^\d+$/.test(memory || '') || (Number(memory) < 1 || Number(memory) > 536870912) || !/^\d+$/.test(pids || '') || (Number(pids) < 1 || Number(pids) > 128)) throw Error('CPU, memory or pids limit not enforced');
      return true;
    },
    async volumePreflight({ image, registry, environment: env }) {
      const output = await helper('preflight', [image, registry, env], ['--mount', `type=volume,src=${volume('content')},dst=/content,readonly`, '--mount', `type=volume,src=${volume('secrets')},dst=/secrets,readonly`]);
      const result = JSON.parse(output);
      if ((result.telegramApi === 'local') !== localApi) throw Error('Telegram transport differs from trusted host configuration');
      return result;
    },
    async volumeSnapshot({ destination }) {
      await helper('snapshot', [], ['--mount', `type=volume,src=${volume('state')},dst=/state,readonly`], destination);
    },
    async backupPreflight(candidate) {
      if (candidate) {
        const ids = (await docker(['ps', '--quiet', '--no-trunc', '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.service=telegram'])).stdout.trim().split(/\s+/).filter(Boolean);
        if (ids.length !== 1 || !/^[a-f0-9]{64}$/.test(ids[0])) throw Error('current service is not uniquely running');
        const [running, image] = (await docker(['inspect', '--format', '{{json .State.Running}}|{{json .Config.Image}}', ids[0]])).stdout.trim().split('|').map(JSON.parse);
        if (running !== true || image !== candidate.image) throw Error('running service differs from committed release');
      }
      await restic(['snapshots', '--json', '--no-lock']);
      const s = await statfs(c.snapshotDir);
      if (Number(s.bavail) * Number(s.bsize) < c.minFreeBytes) throw Error('insufficient snapshot disk space');
      return true;
    },
    async pullAndCheckSpace(candidate) {
      if (!approved(JSON.parse(await readFile(c.approvalFile, 'utf8')), candidate)) throw Error('explicit data compatibility approval required');
      await compose(candidate, ['config', '--quiet']); await compose(candidate, ['pull']);
      if (localApi) {
        await docker(['volume', 'inspect', volume('api-data'), volume('api-credentials')]);
        await docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '1000:1000', '--memory', '64m', '--pids-limit', '32', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', '/bin/sh', '--mount', `type=volume,src=${volume('api-data')},dst=/data`, '--mount', `type=volume,src=${volume('api-credentials')},dst=/credentials,readonly`, c.localApiImage, '-ec', "test -w /data; id=$(cat /credentials/api-id); hash=$(cat /credentials/api-hash); case \"$id\" in ''|*[!0-9]*) exit 1 ;; esac; if [ \"${#id}\" -gt 10 ] || [ \"$id\" -lt 1 ] || [ \"$id\" -gt 2147483647 ]; then exit 1; fi; case \"$hash\" in ''|*[!0-9a-fA-F]*) exit 1 ;; esac; [ \"${#hash}\" -eq 32 ]"]);
      }
      return this.backupPreflight();
    },
    async stopAllAndConfirm(candidate) {
      const ps = args => docker(['ps', '--quiet', '--no-trunc', ...args]);
      const before = (await ps(['--filter', `label=com.docker.compose.project=${project}`])).stdout.trim().split(/\s+/).filter(Boolean);
      if (before.some(id => !/^[a-f0-9]{64}$/.test(id))) throw Error('invalid container ID');
      await compose(candidate, ['stop', '--timeout', '65']);
      if ((await ps(['--filter', `label=com.docker.compose.project=${project}`])).stdout.trim() || (await ps(['--filter', `volume=${volume('state')}`])).stdout.trim()) return false;
      if (before.length) {
        const states = (await docker(['inspect', '--format', '{{json .State}}', ...before])).stdout.trim().split('\n').map(JSON.parse);
        if (states.length !== before.length || states.some(s => s.Status !== 'exited' || s.ExitCode !== 0 || s.OOMKilled !== false)) return false;
      }
      return true;
    },
    async allocateSnapshot(candidate) { return join(c.snapshotDir, `${candidate.runId}-${candidate.digest.slice(7)}-${randomUUID()}`); },
    async encryptedOffsiteAndVerify(destination) {
      const result = await restic(['backup', '--json', '--', destination]);
      const summary = result.stdout.trim().split('\n').map(JSON.parse).find(x => x.message_type === 'summary');
      if (!/^[a-f0-9]{64}$/.test(summary?.snapshot_id || '')) throw Error('restic snapshot missing');
      const target = await mkdtemp(join(c.snapshotDir, '.restore-'));
      try { await restic(['restore', summary.snapshot_id, '--target', target]); await verifySnapshot(join(target, destination.slice(1))); }
      finally { await rm(target, { recursive: true, force: true }); }
      return summary.snapshot_id;
    },
    async checkSchemaWithoutWrite(candidate) { return approved(JSON.parse(await readFile(c.approvalFile, 'utf8')), candidate); },
    async startAndSmoke(candidate) {
      await compose(candidate, ['up', '-d', '--no-build', '--remove-orphans']);
      for (let i = 0; i < 30; i++) {
        try { await compose(candidate, ['exec', '-T', 'telegram', 'node', '-e', "fetch('http://127.0.0.1:8082/healthz').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"]); return true; }
        catch (error) { if (i === 29) throw error; await new Promise(resolve => setTimeout(resolve, 2000)); }
      }
    },
    async recordStagingEvidence(candidate, paymentMode) { if (!['sandbox', 'simulated', 'paykeeper-live-test'].includes(paymentMode)) throw Error('missing verified payment mode'); if (paymentMode === 'simulated') return true; if (paymentMode === 'paykeeper-live-test') { await writeFile(join(c.directory, `staging-${candidate.runId}.json`), JSON.stringify({ version: 2, runId: candidate.runId, digest: candidate.digest, sequence: candidate.sequence, paymentMode }) + '\n', { mode: 0o600, flag: 'wx' }); return true; } await writeFile(join(c.directory, `staging-${candidate.runId}.json`), JSON.stringify({ version: 1, runId: candidate.runId, digest: candidate.digest, sequence: candidate.sequence, paymentMode }) + '\n', { mode: 0o600, flag: 'wx' }); return true; },
    async verifyStagingEvidence(candidate) {
      try { const evidence = JSON.parse(await readFile(join(c.stagingDirectory, `staging-${candidate.runId}.json`), 'utf8')), ledger = JSON.parse(await readFile(join(c.stagingDirectory, 'ledger.json'), 'utf8')); return (c.isolationPolicy === 'rootless-project' ? evidence.version === 2 && evidence.paymentMode === 'paykeeper-live-test' : evidence.version === 1 && evidence.paymentMode === 'sandbox') && evidence.runId === candidate.runId && evidence.digest === candidate.digest && evidence.sequence === candidate.sequence && ledger.phase === 'committed' && ledger.sequence === candidate.sequence && ledger.current === candidate.image; } catch { return false; }
    }
  };
}
export async function main(environment, value) {
  const rollback = value === 'rollback', backup = value === 'backup';
  if (!rollback && !backup && (!/^[1-9][0-9]*$/.test(value || '') || !Number.isSafeInteger(Number(value)))) throw Error('expected numeric run ID');
  const uid = process.getuid?.(), home = userInfo().homedir;
  if (process.platform !== 'linux' || !uid) throw Error('requires a non-root Linux user');
  const config = await loadRootlessConfig(environment, { uid, home });
  await checkRootless({ platform: process.platform, uid, home, environment });
  const token = backup ? '' : (await readFile(config.githubTokenFile, 'utf8')).trim();
  const port = createRootlessPort({ config, environment, uid, home });
  if (environment === 'production') await port.checkProductionResources();
  const adapter = createHostAdapter({ config, token, port, preflightImpl: port.volumePreflight, snapshotImpl: port.volumeSnapshot });
  if (backup) return backupTransaction({ directory: config.directory, port, adapter });
  return deployTransaction({ directory: config.directory, environment, request: rollback ? { rollback: true } : { runId: Number(value) }, adapter });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , environment, value, ...extra] = process.argv;
  if (extra.length) { console.error('invalid arguments'); process.exitCode = 1; }
  else main(environment, value).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(`deployment failed: ${error.message}`); process.exitCode = 1; });
}
