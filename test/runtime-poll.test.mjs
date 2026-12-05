import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { run } from '../src/telegram.mjs';
import { syntheticTelegram } from './helpers/telegram-api.mjs';

test('synthetic polling handles a menu, saves offset, and drains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'poll-')), media = join(dir, 'media'); mkdirSync(media); writeFileSync(join(media, 'v'), 'x');
  const contract = { version: 1, environment: 'staging', bot: { id: 123456, username: 'synthetic_bot' }, courseMode: 'off', paymentMode: 'none', stateDir: dir, contentRoot: media, content: [{ path: 'v', sha256: createHash('sha256').update('x').digest('hex') }] };
  const file = join(dir, 'contract.json'), offset = join(dir, 'offset.json'); writeFileSync(file, JSON.stringify(contract));
  const previous = { ...process.env }; Object.assign(process.env, { TELEGRAM_DEPLOY_CONTRACT: file, TELEGRAM_STATE_FILE: offset, TELEGRAM_BOT_USERNAME: 'synthetic_bot', TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token' });
  const controller = new AbortController();
  const api = syntheticTelegram({ updates: [{ update_id: 7, message: { chat: { id: 11, type: 'private' }, from: { id: 11 }, text: '/start' } }], onRequest(method) { if (method === 'getUpdates' && api.requests.filter(r => r.method === 'getUpdates').length === 2) controller.abort(); } });
  try { await run(controller.signal, { request: api.request, healthPort: 0 }); assert.equal(JSON.parse(readFileSync(offset)).offset, 8); assert.ok(api.requests.some(r => r.method === 'sendMessage')); assert.deepEqual(api.requests.filter(r => r.method === 'getUpdates').map(r => r.body.offset), [0, 8]);
    const restart = new AbortController();
    const replay = syntheticTelegram({ updates: [{ update_id: 7, message: { chat: { id: 11, type: 'private' }, text: '/start' } }], onRequest(method) { if (method === 'getUpdates') restart.abort(); } });
    await run(restart.signal, { request: replay.request, healthPort: 0 });
    assert.equal(replay.requests.find(r => r.method === 'getUpdates').body.offset, 8);
    assert.equal(replay.requests.some(r => r.method === 'sendMessage'), false);
  }
  finally { for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]; Object.assign(process.env, previous); rmSync(dir, { recursive: true, force: true }); }
});

test('injected transport rejects a non-synthetic token', async () => {
  const old = process.env.TELEGRAM_BOT_TOKEN; process.env.TELEGRAM_BOT_TOKEN = '123:ordinary_token';
  try { await assert.rejects(run(new AbortController().signal, { request: async () => { throw new Error('must not be called'); } }), /тестового транспорта/); }
  finally { if (old === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = old; }
});

test('shutdown finishes an active handler and persists offset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drain-')), media = join(dir, 'media'); mkdirSync(media); writeFileSync(join(media, 'v'), 'x');
  const contract = { version: 1, environment: 'staging', bot: { id: 123456, username: 'synthetic_bot' }, courseMode: 'off', paymentMode: 'none', stateDir: dir, contentRoot: media, content: [{ path: 'v', sha256: createHash('sha256').update('x').digest('hex') }] };
  const file = join(dir, 'contract.json'), offset = join(dir, 'offset.json'); writeFileSync(file, JSON.stringify(contract));
  const previous = { ...process.env }; Object.assign(process.env, { TELEGRAM_DEPLOY_CONTRACT: file, TELEGRAM_STATE_FILE: offset, TELEGRAM_BOT_USERNAME: 'synthetic_bot', TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token' });
  const controller = new AbortController(); let release, entered;
  const started = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  const api = syntheticTelegram({ updates: [{ update_id: 7, message: { chat: { id: 11, type: 'private' }, from: { id: 11 }, text: '/start' } }] });
  const request = async (url, options) => { if (url.endsWith('/sendMessage')) { entered(); await gate; } return api.request(url, options); };
  try { const running = run(controller.signal, { request, healthPort: 0 }); await started; controller.abort(); release(); await running; assert.equal(JSON.parse(readFileSync(offset)).offset, 8); }
  finally { release(); for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]; Object.assign(process.env, previous); rmSync(dir, { recursive: true, force: true }); }
});
