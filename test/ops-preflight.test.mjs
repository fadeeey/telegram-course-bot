import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { preflight } from '../tools/ops/preflight.mjs';

test('preflight accepts only the approved digest, contract and intact content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-'));
  try {
    const contentDir = join(dir, 'content'); await mkdir(contentDir);
    await writeFile(join(contentDir, 'lesson.pdf'), 'synthetic');
    const contract = { version: 1, environment: 'staging', bot: { id: 1, username: 'test_bot' }, courseMode: 'learning', paymentMode: 'sandbox', stateDir: '/var/lib/telegram-bot', contentRoot: '/app/course-media', content: [{ path: 'lesson.pdf', sha256: createHash('sha256').update('synthetic').digest('hex') }] };
    const contractFile = join(dir, 'contract.json');
    const save = () => writeFile(contractFile, JSON.stringify(contract)); await save();
    const args = { image: `ghcr.io/example/bot@sha256:${'a'.repeat(64)}`, registry: 'ghcr.io/example/bot', contractFile, contentDir, environment: 'staging' };
    assert.equal((await preflight(args)).contentCount, 1);
    await assert.rejects(preflight({ ...args, image: 'ghcr.io/example/bot:latest' }));
    await assert.rejects(preflight({ ...args, registry: 'ghcr.io/example/other' }));
    await assert.rejects(preflight({ ...args, environment: 'production' }));
    contract.paymentMode = 'public-demo'; await save(); await assert.rejects(preflight(args));
    contract.paymentMode = 'sandbox'; contract.content[0].path = '../outside'; await save(); await assert.rejects(preflight(args));
    await symlink(join(contentDir, 'lesson.pdf'), join(contentDir, 'link.pdf'));
    contract.content[0].path = 'link.pdf'; await save(); await assert.rejects(preflight(args));
    contract.content[0].path = 'lesson.pdf'; await save(); await writeFile(join(contentDir, 'lesson.pdf'), 'altered'); await assert.rejects(preflight(args));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('release preflight accepts simulated learning in staging but never production', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-simulated-'));
  try {
    const contentDir = join(dir, 'content'); await mkdir(contentDir); await writeFile(join(contentDir, 'lesson.pdf'), 'synthetic');
    const contract = { version: 1, environment: 'staging', bot: { id: 1, username: 'test_bot' }, courseMode: 'learning', paymentMode: 'simulated', stateDir: '/var/lib/telegram-bot', contentRoot: '/app/course-media', content: [{ path: 'lesson.pdf', sha256: createHash('sha256').update('synthetic').digest('hex') }] };
    const contractFile = join(dir, 'contract.json'), save = () => writeFile(contractFile, JSON.stringify(contract)); await save();
    const args = { image: `ghcr.io/example/bot@sha256:${'a'.repeat(64)}`, registry: 'ghcr.io/example/bot', contractFile, contentDir, environment: 'staging' };
    assert.equal((await preflight(args)).contentCount, 1);
    contract.environment = 'production'; await save(); await assert.rejects(preflight({ ...args, environment: 'production' }));
    contract.paymentMode = 'sandbox'; await save(); assert.equal((await preflight({ ...args, environment: 'production' })).contentCount, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('preflight permits local transport only in staging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-local-'));
  try {
    const contentDir = join(dir, 'content'); await mkdir(contentDir); await writeFile(join(contentDir, 'lesson.pdf'), 'synthetic');
    const contract = { version: 1, environment: 'staging', bot: { id: 1, username: 'test_bot' }, courseMode: 'learning', paymentMode: 'sandbox', telegramApi: 'local', stateDir: '/var/lib/telegram-bot', contentRoot: '/app/course-media', content: [{ path: 'lesson.pdf', sha256: createHash('sha256').update('synthetic').digest('hex') }] };
    const contractFile = join(dir, 'contract.json'), save = () => writeFile(contractFile, JSON.stringify(contract)); await save();
    const args = { image: `ghcr.io/example/bot@sha256:${'a'.repeat(64)}`, registry: 'ghcr.io/example/bot', contractFile, contentDir, environment: 'staging' };
    assert.equal((await preflight(args)).telegramApi, 'local');
    contract.environment = 'production'; await save(); await assert.rejects(preflight({ ...args, environment: 'production' }));
    contract.environment = 'staging'; contract.telegramApi = 'untrusted'; await save(); await assert.rejects(preflight(args));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('live-test preflight requires staging contract and protected valid configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-live-'));
  try {
    const contentDir = join(dir, 'content'); await mkdir(contentDir); await writeFile(join(contentDir, 'lesson.pdf'), 'synthetic');
    const c = { version: 1, environment: 'staging', bot: { id: 1, username: 'test_bot' }, courseMode: 'learning', paymentMode: 'paykeeper-live-test', stateDir: '/var/lib/telegram-bot', contentRoot: '/app/course-media', content: [{ path: 'lesson.pdf', sha256: createHash('sha256').update('synthetic').digest('hex') }] };
    const contractFile = join(dir, 'contract.json'), secretFile = join(dir, 'bot.env'); await writeFile(contractFile, JSON.stringify(c));
    const valid = 'LEARNING_PAYMENT_MODE=paykeeper-live-test\nPAYKEEPER_LIVE_TEST_CONFIRMED=1\nPAYKEEPER_LIVE_TEST_TELEGRAM_ID=11\nPAYKEEPER_TERMINAL_MODE=live\nPAYKEEPER_FISCAL_PROFILE=service_full_no_vat\nPAYKEEPER_TERMINAL_URL=https://merchant.example/\nPAYKEEPER_API_LOGIN=fixture\nPAYKEEPER_API_PASSWORD=fixture\n';
    const args = { image: `ghcr.io/example/bot@sha256:${'a'.repeat(64)}`, registry: 'ghcr.io/example/bot', contractFile, contentDir, environment: 'staging', secretFile };
    await writeFile(secretFile, valid); assert.equal((await preflight(args)).paymentMode, 'paykeeper-live-test');
    await writeFile(secretFile, valid + 'PAYKEEPER_LIVE_TEST_RUN_ID=sbp-2\n'); assert.equal((await preflight(args)).paymentMode, 'paykeeper-live-test');
    await writeFile(secretFile, valid + 'PAYKEEPER_LIVE_TEST_RUN_ID=../bad\n'); await assert.rejects(preflight(args));
    const secondTester = 'PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID=54\n';
    await writeFile(secretFile, valid + secondTester);
    await assert.rejects(preflight(args));
    c.bot.username = 'MyCourseTestRoomBot';
    await writeFile(contractFile, JSON.stringify(c));
    assert.equal((await preflight(args)).paymentMode, 'paykeeper-live-test');
    c.paymentMode = 'sandbox'; await writeFile(contractFile, JSON.stringify(c)); await writeFile(secretFile, 'PAYKEEPER_LIVE_TEST_RUN_ID=sbp-2\n'); await assert.rejects(preflight(args));
    await writeFile(secretFile, secondTester); await assert.rejects(preflight(args));
    c.paymentMode = 'paykeeper-live-test'; await writeFile(contractFile, JSON.stringify(c));
    await writeFile(secretFile, valid + 'PAYKEEPER_SANDBOX_CONFIRMED=1\n'); await assert.rejects(preflight(args));
    await writeFile(secretFile, valid.replace('PAYKEEPER_LIVE_TEST_TELEGRAM_ID=11', 'PAYKEEPER_LIVE_TEST_TELEGRAM_ID=0')); await assert.rejects(preflight(args));
    c.environment = 'production'; await writeFile(contractFile, JSON.stringify(c)); await assert.rejects(preflight({ ...args, environment: 'production' }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('production live mode requires valid live credentials and permits the local API', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ops-production-live-'));
  try {
    const contentDir = join(dir, 'content'); await mkdir(contentDir); await writeFile(join(contentDir, 'lesson.pdf'), 'synthetic');
    const c = { version: 1, environment: 'production', bot: { id: 1, username: 'test_bot' }, courseMode: 'learning', paymentMode: 'paykeeper-live', telegramApi: 'local', stateDir: '/var/lib/telegram-bot', contentRoot: '/app/course-media', content: [{ path: 'lesson.pdf', sha256: createHash('sha256').update('synthetic').digest('hex') }] };
    const contractFile = join(dir, 'contract.json'), secretFile = join(dir, 'bot.env'); await writeFile(contractFile, JSON.stringify(c));
    const valid = 'LEARNING_PAYMENT_MODE=paykeeper-live\nPAYKEEPER_LIVE_CONFIRMED=1\nPAYKEEPER_TERMINAL_MODE=live\nPAYKEEPER_FISCAL_PROFILE=service_full_no_vat\nPAYKEEPER_TERMINAL_URL=https://merchant.example/\nPAYKEEPER_API_LOGIN=fixture\nPAYKEEPER_API_PASSWORD=fixture\n';
    const args = { image: `ghcr.io/example/bot@sha256:${'a'.repeat(64)}`, registry: 'ghcr.io/example/bot', contractFile, contentDir, environment: 'production', secretFile };
    await writeFile(secretFile, valid); assert.equal((await preflight(args)).telegramApi, 'local');
    for (const bad of [valid.replace('PAYKEEPER_LIVE_CONFIRMED=1', ''), valid + 'PAYKEEPER_LIVE_TEST_RUN_ID=one\n', valid.replace('service_full_no_vat', 'invalid')]) { await writeFile(secretFile, bad); await assert.rejects(preflight(args)); }
    await assert.rejects(preflight({ ...args, secretFile: undefined }));
    c.environment = 'staging'; await writeFile(contractFile, JSON.stringify(c)); await assert.rejects(preflight({ ...args, environment: 'staging' }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
