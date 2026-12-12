import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bindVerifiedMedia, loadContract } from '../src/runtime/contract.mjs';
import { telegramDialog } from '../src/telegram.mjs';
import { preflight } from '../tools/ops/preflight.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('declared lesson covers pass preflight and boot, remain distinct, and reject tampering', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lesson-cover-')), root = join(dir, 'content');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(root); mkdirSync(join(root, 'covers'));
  const content = [];
  for (const n of [1, 2]) for (const [path, value] of [[`lesson-${n}.mp4`, `video-${n}`], [`covers/lesson-${n}.jpg`, `cover-${n}`]]) {
    writeFileSync(join(root, path), value); content.push({ path, sha256: hash(value) });
  }
  const contract = { version: 1, environment: 'staging', bot: { id: 1, username: 'test_bot' }, courseMode: 'learning', paymentMode: 'sandbox', stateDir: dir, contentRoot: root, content };
  const file = join(dir, 'contract.json'), save = () => writeFileSync(file, JSON.stringify(contract)); save();
  const env = { TELEGRAM_DEPLOY_CONTRACT: file, TELEGRAM_STATE_FILE: join(dir, 'state'), TELEGRAM_BOT_USERNAME: 'test_bot', TELEGRAM_COURSE_MODE: 'learning', LEARNING_PAYMENT_MODE: 'sandbox', COURSE_MEDIA_DIR: root };
  const preflightContract = { ...contract, stateDir: '/var/lib/telegram-bot', contentRoot: '/app/course-media' };
  const pfFile = join(dir, 'preflight.json'); writeFileSync(pfFile, JSON.stringify(preflightContract));
  const args = { image: `ghcr.io/example/bot@sha256:${'a'.repeat(64)}`, registry: 'ghcr.io/example/bot', contractFile: pfFile, contentDir: root, environment: 'staging' };
  assert.equal((await preflight(args)).contentCount, 4);
  const media = new Map([1, 2].map(n => [`lesson-${n}`, { path: join(root, `lesson-${n}.mp4`), type: 'video', fingerprint: 'old' }]));
  bindVerifiedMedia(loadContract(env), media);
  assert.equal(media.get('lesson-1').cover.path, realpathSync(join(root, 'covers/lesson-1.jpg')));
  assert.equal(media.get('lesson-2').cover.sha256, hash('cover-2'));
  assert.notEqual(media.get('lesson-1').cover.sha256, media.get('lesson-2').cover.sha256);
  writeFileSync(join(root, 'covers/lesson-1.jpg'), 'tampered');
  assert.throws(() => loadContract(env)); await assert.rejects(preflight(args));
  rmSync(join(root, 'covers/lesson-1.jpg'));
  symlinkSync(join(root, 'covers/lesson-2.jpg'), join(root, 'covers/lesson-1.jpg'));
  assert.throws(() => loadContract(env)); await assert.rejects(preflight(args));
});

for (const mode of ['upload', 'cached', 'stale', 'local', 'no-cover']) {
  test(`lesson transport preserves correct cover: ${mode}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'lesson-transport-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const video = join(dir, 'lesson-2.mp4'), cover = join(dir, 'lesson-2.jpg');
    writeFileSync(video, 'video-2'); writeFileSync(cover, 'cover-2');
    const asset = { path: video, filename: 'lesson-2.mp4', type: 'video', fingerprint: 'v1', video: { width: 1280, height: 720 }, ...(mode !== 'no-cover' ? { cover: { path: cover } } : {}) };
    const calls = []; let cached = ['cached', 'stale', 'no-cover'].includes(mode) ? 'old-id' : undefined;
    const nav = new Map([[42, 7]]); nav.file = () => cached; nav.forgetFile = () => { cached = undefined; }; nav.saveFile = (_c, _f, id) => { cached = id; };
    const handle = telegramDialog(async (method, body) => {
      if (method !== 'editMessageMedia') return;
      calls.push(body);
      if (mode === 'stale' && calls.length === 1) throw Object.assign(new Error(), { status: 400 });
      return { message_id: 7, video: { file_id: 'new-id' }, has_protected_content: true };
    }, 'FixtureBot', new Blob(['video']), nav, { courseFlow: () => ({ clip: 'lesson-2', text: 'Урок' }), media: new Map([['lesson-2', asset]]), release: true, localApi: mode === 'local' });
    const chat = { id: 42, type: 'private' };
    await handle({ callback_query: { id: 'one', from: { id: 42 }, message: { chat, message_id: 7, has_protected_content: true }, data: 'lesson:2' } });
    assert.equal(calls.length, mode === 'stale' ? 2 : 1);
    for (const body of calls) {
      if (mode === 'no-cover') { assert.equal(body.media.media, 'old-id'); assert.equal(body.media.cover, undefined); continue; }
      assert.ok(body instanceof FormData); const item = JSON.parse(body.get('media'));
      assert.equal(item.cover, 'attach://course_cover'); assert.equal(await body.get('course_cover').text(), 'cover-2'); assert.equal(item.width, 1280);
    }
    if (mode !== 'no-cover') {
      const last = calls.at(-1), item = JSON.parse(last.get('media'));
      if (mode === 'cached') assert.equal(item.media, 'old-id');
      else if (mode === 'local') assert.match(item.media, /^file:/);
      else { assert.equal(item.media, 'attach://lesson-2'); assert.equal(await last.get('lesson-2').text(), 'video-2'); }
    }
  });
}
