import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { validateLiveTest } from '../../src/runtime/live-test.mjs';

export async function preflight({ image, registry, contractFile, contentDir, environment, secretFile }) {
  if (!['staging', 'production'].includes(environment)) throw Error('invalid environment');
  if (!/^ghcr\.io\/[a-z0-9._/-]+$/.test(registry) || !new RegExp(`^${registry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@sha256:[a-f0-9]{64}$`).test(image)) throw Error('image is not an allowed immutable digest');
  const contract = JSON.parse(await readFile(contractFile, 'utf8'));
  if (contract.version !== 1 || contract.environment !== environment || contract.stateDir !== '/var/lib/telegram-bot' || contract.contentRoot !== '/app/course-media' || !Array.isArray(contract.content) || !contract.content.length) throw Error('contract mismatch');
  if (![undefined, 'cloud', 'local'].includes(contract.telegramApi) || (contract.telegramApi === 'local' && environment !== 'staging' && contract.paymentMode !== 'paykeeper-live')) throw Error('unapproved Telegram transport');
  if (!contract.bot || !Number.isSafeInteger(contract.bot.id) || contract.bot.id <= 0 || !/^[A-Za-z0-9_]{5,32}$/.test(contract.bot.username || '')) throw Error('invalid bot identity');
  if (contract.courseMode !== 'learning' || !(contract.paymentMode === 'sandbox' || (environment === 'staging' && ['simulated', 'paykeeper-live-test'].includes(contract.paymentMode)) || (environment === 'production' && contract.paymentMode === 'paykeeper-live'))) throw Error('unapproved mode');
  if (['paykeeper-live-test', 'paykeeper-live'].includes(contract.paymentMode) && !secretFile) throw Error('missing live payment configuration');
  if (secretFile) {
    const env = parseEnv(await readFile(secretFile, 'utf8'));
    if (env.LEARNING_PAYKEEPER_SBP !== undefined && !['paykeeper-live', 'paykeeper-live-test'].includes(contract.paymentMode)) throw Error('SBP not allowed in this mode');
    if (contract.paymentMode === 'paykeeper-live-test') validateLiveTest(contract, env);
    else if (contract.paymentMode === 'paykeeper-live') (await import('../../src/runtime/live.mjs')).validateLive(contract, env);
    else if ((env.PAYKEEPER_LIVE_TEST_RUN_ID !== undefined || env.PAYKEEPER_LIVE_TEST_GUEST_ID !== undefined || env.PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID !== undefined)) throw Error('live payment run is not allowed in this mode');
  }
  const root = await realpath(contentDir), seen = new Set();
  for (const entry of contract.content) {
    if (!entry || typeof entry.path !== 'string' || isAbsolute(entry.path) || entry.path.split('/').some(x => !x || x === '.' || x === '..') || !/^[a-f0-9]{64}$/.test(entry.sha256) || seen.has(entry.path)) throw Error('invalid content entry');
    seen.add(entry.path);
    const path = resolve(root, entry.path), rel = relative(root, path);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw Error('content path escapes root');
    let cursor = root;
    for (const part of rel.split(sep)) { cursor = resolve(cursor, part); if ((await lstat(cursor)).isSymbolicLink()) throw Error('content symlink prohibited'); }
    if (!(await lstat(path)).isFile()) throw Error('content is not a file');
    const h = createHash('sha256');
    for await (const chunk of createReadStream(path)) h.update(chunk);
    const hash = h.digest('hex');
    if (hash !== entry.sha256) throw Error('content hash mismatch');
  }
  for (const name of seen) {
    const match = /^covers\/(lesson-[1-6])\.jpg$/.exec(name);
    if (match && !seen.has(`${match[1]}.mp4`)) throw Error('cover has no declared lesson');
  }
  async function checkAll(dir, prefix = '') {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + e.name;
      if (e.isDirectory()) await checkAll(resolve(dir, e.name), name + '/');
      else if (!e.isFile() || !seen.has(name)) throw Error('unlisted or unsupported content');
    }
  }
  await checkAll(root);
  return { environment, digest: image.split('@')[1], contentCount: seen.size, paymentMode: contract.paymentMode, ...(contract.telegramApi === 'local' ? { telegramApi: 'local' } : {}) };
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const [image, registry, contractFile, contentDir, environment] = process.argv.slice(2);
  try { console.log(JSON.stringify(await preflight({ image, registry, contractFile, contentDir, environment }))); }
  catch (error) { console.error(`preflight failed: ${error.message}`); process.exitCode = 1; }
}
