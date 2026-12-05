import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifyRelease } from './release-evidence.mjs';

async function bounded(response, limit) {
  if (!response.ok || !response.body) throw Error('GitHub request failed');
  let length = 0; const chunks = [];
  for await (const chunk of response.body) { length += chunk.length; if (length > limit) throw Error('GitHub response too large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function extractCandidate(zip) {
  const dir = await mkdtemp(join(tmpdir(), 'candidate-'));
  try {
    const path = join(dir, 'artifact.zip'); await writeFile(path, zip, { mode: 0o600, flag: 'wx' });
    const opts = { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 5000 };
    const names = execFileSync('/usr/bin/unzip', ['-Z1', path], opts).trim().split('\n');
    if (names.length !== 1 || names[0] !== 'candidate.json') throw Error('invalid artifact contents');
    return JSON.parse(execFileSync('/usr/bin/unzip', ['-p', path, 'candidate.json'], opts));
  } finally { await rm(dir, { recursive: true, force: true }); }
}
// Token and root-controlled config must be supplied by the host, never through SSH arguments.
export async function fetchCandidate({ config, token, runId, currentSequence, fetchImpl = fetch, extract = extractCandidate }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.repository || '') || !Number.isSafeInteger(runId) || runId <= 0 || !token || !Array.isArray(config.artifactHosts) || !config.artifactHosts.length) throw Error('invalid intake configuration');
  const base = `https://api.github.com/repos/${config.repository}/actions`;
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'telegram-runtime-release' };
  async function json(url) { const r = await fetchImpl(url, { headers, redirect: 'error' }); return JSON.parse((await bounded(r, 1024 * 1024)).toString()); }
  const run = await json(`${base}/runs/${runId}`);
  const list = await json(`${base}/runs/${runId}/artifacts?per_page=100`);
  const matches = list.artifacts?.filter(x => x.name === 'runtime-candidate' && !x.expired) || [];
  if (list.total_count > 100 || matches.length !== 1) throw Error('candidate artifact unavailable or ambiguous');
  const artifact = matches[0];
  if (!Number.isSafeInteger(artifact.id) || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest || '')) throw Error('artifact metadata invalid');
  const response = await fetchImpl(`${base}/artifacts/${artifact.id}/zip`, { headers, redirect: 'manual' });
  if (response.status !== 302) throw Error('artifact redirect missing');
  const target = new URL(response.headers.get('location') || '');
  if (target.protocol !== 'https:' || target.username || target.password || target.port || !config.artifactHosts.includes(target.hostname)) throw Error('unapproved artifact host');
  const archive = await bounded(await fetchImpl(target.href, { redirect: 'error' }), 4 * 1024 * 1024);
  if (`sha256:${createHash('sha256').update(archive).digest('hex')}` !== artifact.digest) throw Error('artifact digest mismatch');
  const manifest = await extract(archive);
  const verified = verifyRelease({ config, run, artifact, manifest, currentSequence });
  return { ...verified, manifest };
}
