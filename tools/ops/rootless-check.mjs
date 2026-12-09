import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { relative, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFile = promisify(execFileCallback);
const volumesFor = environment => ['state', 'content', 'secrets'].map(name => `telegram-${environment}-${name}`);

// Read-only preflight; passing this check does not authorize or perform a deployment.
export async function checkRootless({ platform, uid, home, environment = 'staging', stat = lstat, canonical = realpath, run = execFile }) {
  if (!['staging', 'production'].includes(environment)) throw Error('invalid environment');
  const VOLUMES = volumesFor(environment);
  if (platform !== 'linux' || !Number.isInteger(uid) || uid <= 0) throw Error('requires a non-root Linux user');
  if (!isAbsolute(home) || resolve(home) !== home) throw Error('invalid account home');
  for (const path of ['/run', '/run/user']) {
    const s = await stat(path);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== 0 || (s.mode & 0o022)) throw Error('untrusted runtime parent');
  }
  const runtime = `/run/user/${uid}`, socket = `${runtime}/docker.sock`;
  const dir = await stat(runtime), sock = await stat(socket);
  if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== uid || (dir.mode & 0o077)) throw Error('untrusted user runtime directory');
  if (!sock.isSocket() || sock.isSymbolicLink() || sock.uid !== uid || (sock.mode & 0o007)) throw Error('untrusted rootless Docker socket');
  const env = { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C' };
  const docker = args => run('/usr/bin/docker', ['--host', `unix://${socket}`, ...args], { env, timeout: 15000, maxBuffer: 1024 * 1024 });
  const { stdout } = await docker(['info', '--format', '{{json .}}']);
  const info = JSON.parse(stdout);
  if (!Array.isArray(info.SecurityOptions) || !info.SecurityOptions.some(x => x === 'name=rootless' || x.startsWith('name=rootless,'))) throw Error('daemon is not rootless');
  if (info.CgroupVersion !== '2' || info.CgroupDriver !== 'systemd') throw Error('requires cgroup v2 and systemd');
  if (typeof info.DockerRootDir !== 'string' || !isAbsolute(info.DockerRootDir)) throw Error('invalid Docker data root');
  const realHome = await canonical(home), root = await canonical(info.DockerRootDir);
  const rel = relative(realHome, root);
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw Error('Docker data root is outside account home');
  for (const name of VOLUMES) await docker(['volume', 'inspect', name]);
  return { socket, dockerRoot: root, volumes: VOLUMES, cgroup: 'v2/systemd', limits: 'controller delegation and enforcement not verified', readiness: 'local preflight only; volume ownership, content, backup and restore not verified' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) { console.error('rootless-check takes no arguments'); process.exitCode = 1; }
  else {
    try {
      const uid = process.getuid?.();
      if (process.platform !== 'linux' || !uid) throw Error('requires a non-root Linux user');
      console.log(JSON.stringify(await checkRootless({ platform: process.platform, uid, home: userInfo().homedir })));
    } catch (error) { console.error(`rootless preflight failed: ${error.message}`); process.exitCode = 1; }
  }
}
