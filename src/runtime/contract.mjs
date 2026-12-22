import { purchaseReminderSeries } from "../learning/purchase-reminders.mjs";
import { validateLiveTest } from './live-test.mjs';
import { validateLive } from './live.mjs';
export { validateLive } from './live.mjs';
export { validateLiveTest } from './live-test.mjs';
import { readFileSync, realpathSync, readdirSync, statSync, lstatSync, openSync, readSync, closeSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';

function sha256File(path) {
  const fd = openSync(path, 'r'), hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
  try { let n; while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n)); return hash.digest('hex'); }
  finally { closeSync(fd); }
}

const fail = () => { throw new Error('Проверьте настройки runtime-контракта.'); };

const inside = (root, path) => { const r = relative(root, path); return r && !r.startsWith('..' + sep) && r !== '..' && !isAbsolute(r); };
export function loadContract(env = process.env) {
  if (!env.TELEGRAM_DEPLOY_CONTRACT) return null;
  if (env.TELEGRAM_ENV_FILE) {
    const values = parseEnv(readFileSync(env.TELEGRAM_ENV_FILE, 'utf8'));
    for (const [key, value] of Object.entries(values)) if (!(key in env)) env[key] = value;
  }
  let c;
  try { c = JSON.parse(readFileSync(env.TELEGRAM_DEPLOY_CONTRACT, 'utf8')); } catch { fail(); }
  if (c.version !== 1 || !['staging', 'production'].includes(c.environment) || !Number.isSafeInteger(c.bot?.id) || c.bot.id <= 0 || !/^[A-Za-z0-9_]{5,32}$/.test(c.bot.username ?? '') || !['off', 'demo', 'preview', 'sandbox', 'learning'].includes(c.courseMode) || !['none', 'public-demo', 'sandbox', 'simulated', 'paykeeper-live-test', 'paykeeper-live'].includes(c.paymentMode)) fail();
  if (c.environment === 'production' && (c.courseMode !== 'learning' || c.paymentMode !== 'paykeeper-live')) fail();
  if (c.courseMode === 'learning' && c.paymentMode === 'none') fail();
  if (c.paymentMode === 'simulated' && (c.environment !== 'staging' || c.courseMode !== 'learning' || ['PAYKEEPER_TERMINAL_URL', 'PAYKEEPER_API_LOGIN', 'PAYKEEPER_API_PASSWORD', 'PAYKEEPER_POST_SECRET', 'PAYKEEPER_FISCAL_PROFILE', 'PAYKEEPER_DEMO_PREVIEW_TELEGRAM_ID', 'PAYKEEPER_DEMO_PREVIEW_METHOD'].some(key => env[key]))) fail();
  if (env.LEARNING_PAYKEEPER_SBP !== undefined && !['paykeeper-live', 'paykeeper-live-test'].includes(c.paymentMode)) fail();
  if (c.paymentMode === 'paykeeper-live') validateLive(c, env);
  else if (env.PAYKEEPER_LIVE_CONFIRMED !== undefined) fail();
  if (c.paymentMode === 'paykeeper-live-test') validateLiveTest(c, env);
  else if (env.PAYKEEPER_LIVE_TEST_CONFIRMED || env.PAYKEEPER_LIVE_TEST_TELEGRAM_ID || env.PAYKEEPER_LIVE_TEST_RUN_ID !== undefined || env.PAYKEEPER_LIVE_TEST_GUEST_ID !== undefined || env.PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID !== undefined) fail();
  if (env.PAYKEEPER_CALLBACK_LISTEN_HOST && (env.PAYKEEPER_CALLBACK_LISTEN_HOST !== '0.0.0.0' || c.paymentMode !== 'sandbox')) fail();
  if ((env.TELEGRAM_COURSE_MODE || 'off') !== c.courseMode || (env.LEARNING_PAYMENT_MODE || 'none') !== c.paymentMode || env.TELEGRAM_BOT_USERNAME?.replace(/^@/, '').toLowerCase() !== c.bot.username.toLowerCase()) fail();
  if (![undefined, 'cloud', 'local'].includes(c.telegramApi) || (c.telegramApi === 'local' && c.environment !== 'staging' && !(c.environment === 'production' && c.paymentMode === 'paykeeper-live')) || (env.TELEGRAM_LOCAL_API === '1') !== (c.telegramApi === 'local') || (env.TELEGRAM_LOCAL_API && !['0', '1'].includes(env.TELEGRAM_LOCAL_API)) || env.COURSE_USE_FIXTURES === '1') fail();
  if (!isAbsolute(c.stateDir ?? '') || !isAbsolute(env.TELEGRAM_STATE_FILE ?? '') || !inside(resolve(c.stateDir), resolve(env.TELEGRAM_STATE_FILE)) || !isAbsolute(c.contentRoot ?? '') || !Array.isArray(c.content) || !c.content.length) fail();
  const stateRoot = realpathSync(c.stateDir);
  const stateParent = realpathSync(resolve(env.TELEGRAM_STATE_FILE, '..'));
  if (stateParent !== stateRoot && !inside(stateRoot, stateParent)) fail();
  const existing = lstatSync(env.TELEGRAM_STATE_FILE, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) fail();
  const root = realpathSync(c.contentRoot), seen = new Set();
  for (const item of c.content) {
    if (typeof item.path !== 'string' || isAbsolute(item.path) || item.path.split('/').some(x => !x || x === '.' || x === '..') || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || seen.has(item.path)) fail();
    let cursor = root;
    for (const part of item.path.split('/')) { cursor = join(cursor, part); if (lstatSync(cursor).isSymbolicLink()) fail(); }
    const path = realpathSync(resolve(root, item.path));
    if (!inside(root, path) || !statSync(path).isFile() || sha256File(path) !== item.sha256) fail();
    seen.add(item.path);
  }
  if (['preview', 'sandbox', 'learning'].includes(c.courseMode)) {
    if (!env.COURSE_MEDIA_DIR || realpathSync(env.COURSE_MEDIA_DIR) !== root) fail();
    const walk = (dir, prefix = '') => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const name = prefix + entry.name; if (entry.isDirectory()) walk(join(dir, entry.name), name + '/'); else if (!entry.isFile() || !seen.has(name)) fail(); } };
    walk(root);
  }
  return c;
}
export function verifyBot(c, bot) {
  if (c && (bot?.id !== c.bot.id || bot?.username?.toLowerCase() !== c.bot.username.toLowerCase())) fail();
}

export function callbackListenHost(contract, env = process.env) {
  return contract && env.PAYKEEPER_CALLBACK_LISTEN_HOST === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1";
}

export function bindVerifiedMedia(contract, media) {
  if (!contract) return media;
  const root = realpathSync(contract.contentRoot);
  const declared = new Map(contract.content.map(item => [item.path, item.sha256]));
  for (const [key, asset] of media) {
    const path = realpathSync(asset.path);
    const name = relative(root, path).split(sep).join('/');
    const digest = declared.get(name);
    if (!inside(root, path) || !digest || sha256File(path) !== digest) fail();
    const coverName = asset.type === 'video' && /^lesson-[1-6]$/.test(key) ? `covers/${key}.jpg` : null;
    const coverDigest = declared.get(coverName);
    let cover;
    if (coverDigest) {
      const coverPath = resolve(root, coverName);
      let cursor = root;
      for (const part of coverName.split('/')) { cursor = join(cursor, part); if (lstatSync(cursor).isSymbolicLink()) fail(); }
      const resolved = realpathSync(coverPath);
      if (!inside(root, resolved) || !statSync(resolved).isFile() || sha256File(resolved) !== coverDigest) fail();
      cover = { path: resolved, sha256: coverDigest };
    }
    media.set(key, { ...asset, fingerprint: 'sha256:' + digest, ...(cover ? { cover } : {}) });
  }
  for (const [name] of declared) {
    const match = /^covers\/(lesson-[1-6])\.jpg$/.exec(name);
    if (match && (!media.has(match[1]) || media.get(match[1]).type !== 'video')) fail();
  }
  return media;
}

// An invalid allowlist never grants a partial set of owner privileges.
export function learningOwnerIds(value = '') {
  if (!value.trim()) return new Set();
  const parts=value.split(',').map(part=>part.trim());
  if (parts.some(part=>!/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)) || Number(part)<=0)) return new Set();
  return new Set(parts.map(Number));
}

export function learningNotificationSettings(value) {
  return { remindersEnabled: [undefined, '', '1'].includes(value), marketingEnabled: value === '1' && Boolean(purchaseReminderSeries) };
}
