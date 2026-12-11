import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, mkdir, writeFile, mkdtemp, rm, statfs, realpath } from 'node:fs/promises';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHostAdapter } from './host-adapter.mjs';
import { deployTransaction } from './deploy-transaction.mjs';
import { verifySnapshot } from './snapshot.mjs';

const execFile = promisify(execFileCallback);
const CONFIG = '/etc/telegram-runtime';
const PATHS = ['composeFile','emptyEnvFile','contractFile','secretFile','contentDir','stateDir','directory','snapshotDir','resticPasswordFile','githubTokenFile','approvalFile','stagingDirectory'];
async function protectedPath(path, directory = false) {
  if (!isAbsolute(path) || resolve(path) !== path) throw Error('path must be absolute and canonical');
  let p = path;
  while (true) {
    const s = await lstat(p);
    if (s.isSymbolicLink() || s.uid !== 0 || (s.mode & 0o022)) throw Error(`unprotected path: ${p}`);
    if (p === path && (directory ? !s.isDirectory() : !s.isFile())) throw Error('wrong path type');
    if (p === '/') break;
    p = dirname(p);
  }
}
export function validatePermissions({ secret, secretParent, contract, githubToken, resticPassword }) {
  const exact = (s, uid, gid, mode) => s.uid === uid && s.gid === gid && (s.mode & 0o7777) === mode;
  if (!exact(secret, 0, 1000, 0o440) || !exact(secretParent, 0, 0, 0o700)) throw Error('bot secret permissions invalid');
  if (!exact(contract, 0, 1000, 0o440)) throw Error('contract permissions invalid');
  for (const s of [githubToken, resticPassword]) if (!exact(s, 0, 0, 0o600)) throw Error('host credential permissions invalid');
}
export function validResticRepository(value) { return typeof value === 'string' && value.startsWith('sftp:') && !/[\r\n]/.test(value); }
function validRunId(value) { return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)); }
export async function loadConfig(environment) {
  if (!['staging', 'production'].includes(environment)) throw Error('invalid environment');
  const path = `${CONFIG}/${environment}.json`;
  await protectedPath(path);
  const c = JSON.parse(await readFile(path, 'utf8'));
  for (const key of PATHS) if (typeof c[key] !== 'string' || !isAbsolute(c[key]) || resolve(c[key]) !== c[key]) throw Error(`invalid ${key}`);
  for (const key of ['composeFile','emptyEnvFile','contractFile','secretFile','resticPasswordFile','githubTokenFile','approvalFile']) await protectedPath(c[key]);
  for (const key of ['directory','snapshotDir','stagingDirectory']) await protectedPath(c[key], true);
  validatePermissions({ secret: await lstat(c.secretFile), secretParent: await lstat(dirname(c.secretFile)), contract: await lstat(c.contractFile), githubToken: await lstat(c.githubTokenFile), resticPassword: await lstat(c.resticPasswordFile) });
  for (const key of ['stateDir','contentDir']) if ((await realpath(c[key])) !== c[key] || !(await lstat(c[key])).isDirectory()) throw Error(`invalid directory: ${key}`);
  if ((await readFile(c.emptyEnvFile, 'utf8')).trim()) throw Error('compose env file must be empty');
  if (!/^telegram-(staging|production)$/.test(c.project) || c.project !== `telegram-${environment}` || !Number.isSafeInteger(c.minFreeBytes) || c.minFreeBytes < 1 || !validResticRepository(c.resticRepository)) throw Error('invalid host configuration');
  return c;
}

// run is injectable for tests; production uses fixed executables and a clean environment.
export function createLinuxPort({ config: c, environment, run = execFile }) {
  const approved = (a, candidate) => candidate.rollbackFrom
    ? a.version === 1 && a.action === 'rollback' && a.environment === environment && a.fromImage === candidate.rollbackFrom && a.toImage === candidate.image && a.stateDir === c.stateDir && a.contentDir === c.contentDir && a.compatible === true
    : a.version === 1 && a.environment === environment && a.runId === candidate.runId && a.digest === candidate.digest && a.stateDir === c.stateDir && a.compatible === true;
  const baseEnv = { PATH: '/usr/bin:/bin', HOME: '/root', LANG: 'C', DOCKER_CONFIG: '/root/.docker' };
  const call = async (exe, args, env = baseEnv) => run(exe, args, { env, timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
  const compose = (candidate, args) => call('/usr/bin/docker', ['compose', '--project-name', c.project, '--project-directory', dirname(c.composeFile), '--env-file', c.emptyEnvFile, '-f', c.composeFile, ...args], { ...baseEnv, RUNTIME_IMAGE: candidate.image, RUNTIME_STATE_DIR: c.stateDir, RUNTIME_CONTENT_DIR: c.contentDir, RUNTIME_CONTRACT: c.contractFile, RUNTIME_SECRET_FILE: c.secretFile });
  const restic = args => call('/usr/bin/restic', ['-r', c.resticRepository, '--password-file', c.resticPasswordFile, ...args]);
  return {
    async pullAndCheckSpace(candidate) {
      const approval = JSON.parse(await readFile(c.approvalFile, 'utf8'));
      if (!approved(approval, candidate)) throw Error('explicit data compatibility approval required');
      await compose(candidate, ['config', '--quiet']);
      await compose(candidate, ['pull']);
      const s = await statfs(c.snapshotDir); return Number(s.bavail) * Number(s.bsize) >= c.minFreeBytes;
    },
    async stopAllAndConfirm(candidate) {
      const ps = () => call('/usr/bin/docker', ['ps', '--quiet', '--no-trunc', '--filter', `label=com.docker.compose.project=${c.project}`]);
      const before = (await ps()).stdout.trim().split(/\s+/).filter(Boolean);
      if (before.some(id => !/^[a-f0-9]{64}$/.test(id))) throw Error('invalid container ID');
      await compose(candidate, ['stop', '--timeout', '65']);
      if ((await ps()).stdout.trim()) return false;
      if (before.length) {
        const { stdout } = await call('/usr/bin/docker', ['inspect', '--format', '{{json .State}}', ...before]);
        const states = stdout.trim().split('\n').map(line => JSON.parse(line));
        if (states.length !== before.length || states.some(state => state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false)) return false;
      }
      const lock = join(c.stateDir, '.runtime.lock');
      try { await lstat(lock); } catch (error) { if (error.code === 'ENOENT' && !before.length) return true; throw error; }
      await call('/usr/bin/flock', ['-n', lock, '/usr/bin/true']);
      return true;
    },
    async allocateSnapshot(candidate) { return join(c.snapshotDir, `${candidate.runId}-${candidate.digest.slice(7)}-${crypto.randomUUID()}`); },
    async encryptedOffsiteAndVerify(destination) {
      const result = await restic(['backup', '--json', '--', destination]);
      const summary = result.stdout.trim().split('\n').map(line => JSON.parse(line)).find(x => x.message_type === 'summary');
      if (!/^[a-f0-9]{64}$/.test(summary?.snapshot_id || '')) throw Error('restic snapshot missing');
      const target = await mkdtemp(join(c.snapshotDir, '.restore-'));
      try { await restic(['restore', summary.snapshot_id, '--target', target]); await verifySnapshot(join(target, destination.slice(1))); }
      finally { await rm(target, { recursive: true, force: true }); }
      return true;
    },
    async checkSchemaWithoutWrite(candidate) {
      const a = JSON.parse(await readFile(c.approvalFile, 'utf8'));
      return approved(a, candidate);
    },
    async startAndSmoke(candidate) {
      await compose(candidate, ['up', '-d', '--no-build', '--remove-orphans']);
      for (let attempt = 0; attempt < 30; attempt++) {
        try { await compose(candidate, ['exec', '-T', 'telegram', 'node', '-e', "fetch('http://127.0.0.1:8082/healthz').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"]); return true; }
        catch (error) { if (attempt === 29) throw error; await new Promise(resolve => setTimeout(resolve, 2000)); }
      }
    },
    async recordStagingEvidence(candidate, paymentMode) {
      if (!['sandbox', 'simulated', 'paykeeper-live-test'].includes(paymentMode)) throw Error('missing verified payment mode'); if (['simulated', 'paykeeper-live-test'].includes(paymentMode)) return true;
      await writeFile(join(c.directory, `staging-${candidate.runId}.json`), JSON.stringify({ version: 1, runId: candidate.runId, digest: candidate.digest, sequence: candidate.sequence, paymentMode }) + '\n', { mode: 0o600, flag: 'wx' }); return true;
    },
    async verifyStagingEvidence(candidate) {
      try {
        const evidence = JSON.parse(await readFile(join(c.stagingDirectory, `staging-${candidate.runId}.json`), 'utf8'));
        const ledger = JSON.parse(await readFile(join(c.stagingDirectory, 'ledger.json'), 'utf8'));
        return evidence.version === 1 && evidence.paymentMode === 'sandbox' && evidence.runId === candidate.runId && evidence.digest === candidate.digest && evidence.sequence === candidate.sequence && ledger.phase === 'committed' && ledger.sequence === candidate.sequence && ledger.current === candidate.image;
      } catch { return false; }
    }
  };
}
export async function main(environment, runId) {
  const rollback = runId === 'rollback';
  if (!rollback && !validRunId(runId)) throw Error('expected numeric run ID');
  if (process.getuid?.() !== 0) throw Error('must run as root');
  const config = await loadConfig(environment);
  const token = (await readFile(config.githubTokenFile, 'utf8')).trim();
  const port = createLinuxPort({ config, environment });
  const adapter = createHostAdapter({ config, token, port });
  return deployTransaction({ directory: config.directory, environment, request: rollback ? { rollback: true } : { runId: Number(runId) }, adapter });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , environment, runId, ...extra] = process.argv;
  if (extra.length) { console.error('invalid arguments'); process.exitCode = 1; }
  else main(environment, runId).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(`deployment failed: ${error.message}`); process.exitCode = 1; });
}
