import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadContract, verifyBot, callbackListenHost } from '../src/runtime/contract.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'contract-')), media = join(dir, 'media'); mkdirSync(media);
  writeFileSync(join(media, 'clip.mp4'), 'abc');
  const c = { version: 1, environment: 'staging', bot: { id: 123456, username: 'synthetic_bot' }, courseMode: 'off', paymentMode: 'none', stateDir: dir, contentRoot: media, content: [{ path: 'clip.mp4', sha256: createHash('sha256').update('abc').digest('hex') }] };
  const file = join(dir, 'contract.json');
  const env = { TELEGRAM_DEPLOY_CONTRACT: file, TELEGRAM_STATE_FILE: join(dir, 'offset.json'), TELEGRAM_BOT_USERNAME: 'synthetic_bot' };
  return { dir, media, c, file, env, save: () => writeFileSync(file, JSON.stringify(c)) };
}
test('legacy defaults and verified contract', () => {
  assert.equal(loadContract({}), null); const f = fixture();
  try { f.save(); assert.equal(loadContract(f.env).environment, 'staging'); verifyBot(f.c, { id: 123456, username: 'synthetic_bot' }); assert.throws(() => verifyBot(f.c, { id: 999, username: 'synthetic_bot' })); } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
test('reject mismatched mode, traversal, tampered bytes, and state outside', () => {
  const f = fixture(); try {
    f.save(); assert.throws(() => loadContract({ ...f.env, PAYKEEPER_LIVE_TEST_RUN_ID: 'sbp-2' }));
    assert.throws(() => loadContract({ ...f.env, TELEGRAM_COURSE_MODE: 'learning' }));
    assert.throws(() => loadContract({ ...f.env, PAYKEEPER_CALLBACK_LISTEN_HOST: '0.0.0.0' }));
    assert.throws(() => loadContract({ ...f.env, PAYKEEPER_CALLBACK_LISTEN_HOST: '8.8.8.8' }));
    assert.throws(() => loadContract({ ...f.env, TELEGRAM_STATE_FILE: '/tmp/outside' }));
    f.c.content[0].path = '../bad'; f.save(); assert.throws(() => loadContract(f.env));
    f.c.content[0].path = 'clip.mp4'; f.save(); writeFileSync(join(f.media, 'clip.mp4'), 'xyz'); assert.throws(() => loadContract(f.env));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
test('env file is opt-in and does not override explicit environment', () => {
  const f = fixture(); try { f.save(); const file = join(f.dir, 'secrets'); writeFileSync(file, 'TELEGRAM_BOT_USERNAME=wrong\nEXAMPLE_SECRET=synthetic\n'); f.env.TELEGRAM_ENV_FILE = file; loadContract(f.env); assert.equal(f.env.EXAMPLE_SECRET, 'synthetic'); assert.equal(f.env.TELEGRAM_BOT_USERNAME, 'synthetic_bot'); } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('health readiness requires a recent poll and drops on drain', async () => {
  const { startHealth } = await import('../src/runtime/health.mjs');
  const h = await startHealth(0); const base = `http://127.0.0.1:${h.address.port}`;
  try { assert.equal((await fetch(base + '/healthz')).status, 503); assert.equal((await fetch(base + '/livez')).status, 200); h.poll(); assert.equal((await fetch(base + '/healthz')).status, 200); h.drain(); assert.equal((await fetch(base + '/healthz')).status, 503); }
  finally { await h.close(); }
});

test('shutdown deadline fires and can be cancelled', async () => {
  const { armShutdownDeadline } = await import('../src/runtime/shutdown.mjs');
  let fired = 0;
  const keepAlive = setTimeout(() => {}, 150);
  try { armShutdownDeadline(() => fired++, 10); await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(fired, 1);
    const cancel = armShutdownDeadline(() => fired++, 10); cancel(); await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(fired, 1); }
  finally { clearTimeout(keepAlive); }
});

test('callback wildcard requires the sandbox deployment contract', () => {
  const f = fixture(); try {
    f.c.courseMode = 'learning'; f.c.paymentMode = 'sandbox'; f.save();
    const env = { ...f.env, TELEGRAM_COURSE_MODE: 'learning', LEARNING_PAYMENT_MODE: 'sandbox', COURSE_MEDIA_DIR: f.media, PAYKEEPER_CALLBACK_LISTEN_HOST: '0.0.0.0' };
    const c = loadContract(env); assert.equal(callbackListenHost(c, env), '0.0.0.0');
    assert.equal(callbackListenHost(null, env), '127.0.0.1');
    assert.equal(callbackListenHost(c, {}), '127.0.0.1');
    assert.throws(() => loadContract({ ...env, PAYKEEPER_CALLBACK_LISTEN_HOST: '8.8.8.8' }));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('production permits only explicitly confirmed live learning payment', () => {
  const f = fixture(); try {
    f.c.environment = 'production'; f.save(); assert.throws(() => loadContract(f.env));
    f.c.courseMode = 'learning'; f.c.paymentMode = 'public-demo'; f.save();
    const env = { ...f.env, TELEGRAM_COURSE_MODE: 'learning', COURSE_MEDIA_DIR: f.media, LEARNING_PAYMENT_MODE: 'public-demo' };
    assert.throws(() => loadContract(env));
    f.c.paymentMode = 'sandbox'; f.save(); env.LEARNING_PAYMENT_MODE = 'sandbox'; assert.throws(() => loadContract(env));
    f.c.paymentMode = 'paykeeper-live'; f.save(); Object.assign(env, {LEARNING_PAYMENT_MODE:'paykeeper-live',PAYKEEPER_LIVE_CONFIRMED:'1',PAYKEEPER_TERMINAL_MODE:'live',PAYKEEPER_FISCAL_PROFILE:'service_full_no_vat',PAYKEEPER_TERMINAL_URL:'https://merchant.example/',PAYKEEPER_API_LOGIN:'fixture',PAYKEEPER_API_PASSWORD:'fixture'});
    assert.equal(loadContract(env).environment, 'production');
    f.c.telegramApi='local'; f.save(); assert.equal(loadContract({...env,TELEGRAM_LOCAL_API:'1'}).telegramApi,'local');
    assert.throws(() => loadContract({...env,TELEGRAM_LOCAL_API:'1',PAYKEEPER_LIVE_TEST_RUN_ID:'x'}));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('verified digest replaces metadata fingerprint and invalidates cached file_id', async () => {
  const { bindVerifiedMedia } = await import('../src/runtime/contract.mjs');
  const { openNavigation } = await import('../src/telegram.mjs');
  const { utimesSync, statSync } = await import('node:fs');
  const f = fixture(); try {
    const file = join(f.media, 'clip.mp4'), timestamp = statSync(file).mtime;
    let media = bindVerifiedMedia(f.c, new Map([['clip', { path: file, fingerprint: 'same-size-and-time' }]]));
    const nav = openNavigation(join(f.dir, 'cache.sqlite'), 1);
    try {
      nav.saveFile('clip', media.get('clip').fingerprint, 'old-file-id');
      writeFileSync(file, 'xyz'); utimesSync(file, timestamp, timestamp);
      assert.throws(() => bindVerifiedMedia(f.c, new Map([['clip', { path: file }]])));
      f.c.content[0].sha256 = createHash('sha256').update('xyz').digest('hex');
      media = bindVerifiedMedia(f.c, new Map([['clip', { path: file, fingerprint: 'same-size-and-time' }]]));
      assert.equal(nav.file('clip', media.get('clip').fingerprint), undefined);
      assert.throws(() => bindVerifiedMedia(f.c, new Map([['other', { path: join(f.dir, 'cache.sqlite') }]])));
    } finally { nav.close(); }
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('abort stops callback admission before draining accepted request', async () => {
  const { createServer } = await import('node:http');
  const { closeServerOnAbort } = await import('../src/runtime/shutdown.mjs');
  let entered, release; const started = new Promise(r => { entered = r; }); const gate = new Promise(r => { release = r; });
  const server = createServer(async (_req, res) => { entered(); await gate; res.end('ok'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`; const controller = new AbortController();
  const close = closeServerOnAbort(server, controller.signal);
  try {
    const first = fetch(url, { headers: { connection: 'close' } }); await started; controller.abort();
    assert.equal(server.listening, false);
    await assert.rejects(fetch(url, { headers: { connection: 'close' } }));
    release(); assert.equal(await (await first).text(), 'ok'); await close();
  } finally { release(); await close(); }
});

test('cleanup invokes remaining closures after one rejects', async () => {
  const { cleanupAll } = await import('../src/runtime/shutdown.mjs'); const order = [];
  await assert.rejects(cleanupAll([async () => { order.push('worker'); throw Error('private data'); }, () => order.push('listener'), () => order.push('store')]));
  assert.deepEqual(order, ['worker', 'listener', 'store']);
});

test('simulated learning is opt-in staging only, with no callback or implicit fallback', () => {
  const f = fixture();
  try {
    f.c.courseMode = 'learning'; f.c.paymentMode = 'simulated'; f.save();
    const env = { ...f.env, TELEGRAM_COURSE_MODE: 'learning', LEARNING_PAYMENT_MODE: 'simulated', COURSE_MEDIA_DIR: f.media };
    assert.equal(loadContract(env).paymentMode, 'simulated');
    assert.throws(() => loadContract({ ...env, LEARNING_PAYMENT_MODE: '' }));
    assert.throws(() => loadContract({ ...env, PAYKEEPER_CALLBACK_LISTEN_HOST: '0.0.0.0' }));
    assert.throws(() => loadContract({ ...env, PAYKEEPER_API_LOGIN: 'unexpected' }));
    assert.throws(() => loadContract({ ...env, PAYKEEPER_POST_SECRET: 'unexpected' }));
    f.c.environment = 'production'; f.save(); assert.throws(() => loadContract(env));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('local Telegram API requires an explicit matching staging contract', () => {
  const f = fixture();
  try {
    f.c.telegramApi = 'local'; f.save();
    assert.equal(loadContract({ ...f.env, TELEGRAM_LOCAL_API: '1' }).telegramApi, 'local');
    assert.throws(() => loadContract(f.env));
    f.c.telegramApi = 'cloud'; f.save(); assert.throws(() => loadContract({ ...f.env, TELEGRAM_LOCAL_API: '1' }));
    f.c.telegramApi = 'local'; f.c.environment = 'production'; f.c.courseMode = 'learning'; f.c.paymentMode = 'sandbox'; f.save();
    assert.throws(() => loadContract({ ...f.env, TELEGRAM_LOCAL_API: '1', TELEGRAM_COURSE_MODE: 'learning', LEARNING_PAYMENT_MODE: 'sandbox', COURSE_MEDIA_DIR: f.media }));
    f.c.environment = 'staging'; f.c.telegramApi = 'other'; f.save(); assert.throws(() => loadContract({ ...f.env, TELEGRAM_LOCAL_API: '1' }));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('large media verification keeps memory bounded for both contract and media binding', async () => {
  const { truncateSync } = await import('node:fs'); const { spawnSync } = await import('node:child_process');
  const f = fixture();
  try {
    const path = join(f.media, 'clip.mp4'), size = 96 * 1024 * 1024; writeFileSync(path, ''); truncateSync(path, size);
    const hash = createHash('sha256'), block = Buffer.alloc(1024 * 1024); for (let i = 0; i < 96; i++) hash.update(block);
    f.c.content[0].sha256 = hash.digest('hex'); f.save();
    const script = `import { loadContract, bindVerifiedMedia } from './src/runtime/contract.mjs'; const env=JSON.parse(process.argv[1]); const before=process.memoryUsage().rss; const c=loadContract(env); bindVerifiedMedia(c,new Map([['clip',{path:process.argv[2]}]])); console.log(process.memoryUsage().rss-before);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(f.env), path], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr); assert.ok(Number(child.stdout.trim()) < 50 * 1024 * 1024, `RSS grew ${child.stdout.trim()} bytes`);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
