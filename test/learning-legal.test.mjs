import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLearningApplication } from '../src/learning/app.mjs';
import { telegramDialog } from '../src/telegram.mjs';
import { createLegalDocuments } from '../src/learning/legal.mjs';

const day = Date.parse('2026-12-17T12:00Z');
const privateChat = id => ({ chatType: 'private', chat: { id, type: 'private' } });
const docs = Object.fromEntries([
  ['offer', 'public_offer'], ['privacy', 'privacy_policy'], ['consent', 'personal_data_consent'],
].map(([id, name]) => [id, readFileSync(new URL('../docs/legal/' + name + '.md', import.meta.url), 'utf8')]));
const draft = { format: 1, status: 'draft', version: '2026-12-17.1', documents: docs };
const buttons = screen => screen.reply_markup.inline_keyboard.flat();
const target = (view, pattern) => buttons(view).find(b => pattern.test(b.callback_data))?.callback_data;

function setup(t, environment, username = 'MyCourseTestRoomBot') {
  const temp = mkdtempSync(join(tmpdir(), 'course-legal-'));
  const load = createLegalDocuments({ environment }, join(temp, 'deploy-contract.json'), () => day);
  const app = createLearningApplication(':memory:', { secret: 'legal-fixture', username, legalDocuments: load, ownerIds: new Set([42, 43]) });
  t.after(() => { app.close(); rmSync(temp, { recursive: true, force: true }); });
  const put = (bundle, file = 'legal-drafts.json') => writeFileSync(join(temp, file), JSON.stringify(bundle), { mode: 0o600 });
  const handle = (action, id = 42, context = privateChat(id)) => app.handle(id, action, undefined, context);
  return { app, temp, put, handle, load };
}

test('before onboarding the first owner start links all documents and needs only two independent choices', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  // A completed preview of the old staging screen does not suppress the one-time new layout.
  const prior = createHash('sha256').update(JSON.stringify([draft.version, docs.offer, docs.privacy, docs.consent])).digest('hex');
  app.store.run('INSERT INTO learning_legal_beta VALUES (42,?,7,1)', prior);
  let view = handle('start');
  assert.equal(view.text, [
    'Документы курса', '', 'Политика обработки персональных данных', 'Согласие на обработку персональных данных',
    'Договор-оферта', '', 'Подтвердите согласие и принятие оферты, чтобы продолжить.',
  ].join('\n'));
  assert.doesNotMatch(view.text, /черновик|тест|акцепт/i);
  assert.deepEqual(view.entities.map(entity => view.text.slice(entity.offset, entity.offset + entity.length)), [
    'Политика обработки персональных данных', 'Согласие на обработку персональных данных', 'Договор-оферта',
  ]);
  assert.equal(view.entities.length, 3);
  assert.equal(target(view, /:mark:privacy$/), undefined);
  assert.equal(app.store.account(42), undefined);
  assert.equal(target(view, /:continue$/), undefined);
  const agree = buttons(view).find(b => b.callback_data.endsWith(':mark:consent'));
  assert.match(agree.text, /Согласен на обработку персональных данных$/);
  view = handle(agree.callback_data);
  assert.equal(target(view, /:continue$/), undefined);
  const offer = buttons(view).find(b => b.callback_data.endsWith(':mark:offer'));
  assert.match(offer.text, /Принимаю оферту$/);
  view = handle(offer.callback_data);
  assert.ok(buttons(view).filter(b => b.text.startsWith('✓ ')).length === 2);

  const go = target(view, /:continue$/);
  assert.ok(go);
  assert.equal(app.store.one('SELECT flags FROM learning_legal_beta WHERE owner_id=42 AND revision<>?', prior).flags, 6);
  assert.equal(app.store.account(42), undefined);
  const welcome = handle(go);
  assert.match(welcome.text, /Психология в горных лыжах/);
  assert.ok(app.store.account(42));
  assert.equal(app.store.one('SELECT continued FROM learning_legal_beta WHERE owner_id=42 AND revision<>?', prior).continued, 1);
  assert.doesNotMatch(handle('start').text, /Подтвердите согласие/);
  assert.equal(app.store.all('SELECT * FROM learning_rules_acceptance').length, 0);
});

test('the Telegram entry opens a protected full attachment or a protected adjacent album without moving the active card', async t => {
  const { app, put } = setup(t, 'staging');
  put(draft);
  const calls = [];
  const navigation = new Map();
  let nextMessageId = 100;
  const dialog = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    return { message_id: ++nextMessageId };
  }, 'MyCourseTestRoomBot', new Blob(), navigation, { learning: true, courseFlow: app.handle });
  const start = (input = '', id = 42) => dialog({ message: { ...privateChat(id), text: '/start' + input, from: { id } } });
  await start();
  const active = navigation.get(42);
  const entry = calls.find(x => x.method === 'sendMessage').body;
  assert.equal(entry.protect_content, true);
  assert.deepEqual(entry.link_preview_options, { is_disabled: true });

  for (const [index, id] of ['privacy', 'consent', 'offer'].entries()) {
    const { type, url } = entry.entities[index];
    assert.equal(type, 'text_link');
    const link = new URL(url);
    assert.equal(link.origin, 'https://t.me');
    assert.equal(link.pathname, '/MyCourseTestRoomBot');
    const payload = link.searchParams.get('start');
    assert.match(payload, new RegExp('^legal_beta_[a-f0-9]{20}_' + id + '$'));
    await start(' ' + payload);
    const sent = calls.at(-1);
    assert.equal(sent.method, 'sendDocument');
    assert.equal(sent.body.get('chat_id'), '42');
    assert.equal(sent.body.get('protect_content'), 'true');
    assert.equal(await sent.body.get('legal_0').text(), docs[id]);
    assert.match(sent.body.get('legal_0').name, /\.txt$/);
    assert.equal(navigation.get(42), active);
  }
  const link = new URL(entry.entities[0].url);
  await start(' ' + link.searchParams.get('start'), 7);
  assert.equal(calls.filter(x => x.method === 'sendDocument').length, 3);
  assert.equal(app.store.all('SELECT * FROM learning_legal_beta').length, 0);

  const files = entry.reply_markup.inline_keyboard.flat().find(b => b.callback_data.endsWith(':files'));
  await dialog({ callback_query: {
    id: 'files', from: { id: 42 }, data: files.callback_data,
    message: { message_id: active, chat: privateChat(42).chat, has_protected_content: true },
  } });
  const album = calls.find(x => x.method === 'sendMediaGroup');
  const media = JSON.parse(album.body.get('media'));
  assert.deepEqual(media.map(item => item.type), ['document', 'document', 'document']);
  assert.equal(album.body.get('protect_content'), 'true');
  assert.equal(navigation.get(42), active);
  assert.equal(app.store.all('SELECT * FROM learning_legal_beta').length, 0);
});

test('staging choices stay private, isolated by exact revision and preserve existing access', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  app.store.observe({ id: 42 });
  const order = app.store.checkout(42, { buyerRole: 'athlete' });
  app.store.pay(42, order.id);
  const progressBefore = app.store.all('SELECT * FROM block_progress');
  const ordersBefore = app.store.all('SELECT * FROM orders');
  assert.doesNotMatch(handle('start', 1).text, /Подтвердите согласие/);
  assert.doesNotMatch(handle('start', 42, { chatType: 'group', chat: { id: 42, type: 'group' } }).text, /Подтвердите согласие/);
  const entry = handle('start');
  const mark = target(entry, /:mark:consent$/);
  const go = mark.replace(/:mark:consent$/, ':continue');
  for (const [id, context] of [[1, privateChat(1)], [42, privateChat(43)]]) {
    assert.match(handle(mark, id, context).text, /недоступны/);
  }
  assert.equal(app.store.all('SELECT * FROM learning_legal_beta').length, 0);
  handle(mark);
  assert.doesNotMatch(buttons(handle('start', 43)).find(b => b.callback_data.endsWith(':mark:consent')).text, /^✓ /u);
  assert.equal(target(handle(go), /:continue$/), undefined);
  handle(target(entry, /:mark:offer$/));
  handle(go);
  assert.deepEqual(app.store.all('SELECT * FROM orders'), ordersBefore);
  assert.deepEqual(app.store.all('SELECT * FROM block_progress'), progressBefore);

  put({ ...draft, documents: { ...docs, consent: docs.consent + '\nДополнительный абзац.' } });
  assert.match(handle('start').text, /Подтвердите согласие/);
  assert.match(handle(mark).text, /недоступны/);
  assert.equal(app.store.all('SELECT * FROM learning_legal_beta').length, 1);
});

test('another staging bot never enables the owner preview', t => {
  const { app, put, handle } = setup(t, 'staging', 'UnrelatedFixtureBot');
  put(draft);
  assert.doesNotMatch(handle('start').text, /Подтвердите согласие/);
  assert.equal(app.store.one("SELECT name FROM sqlite_master WHERE name='learning_legal_beta'"), undefined);
});

test('production ignores the staging bundle and serves only current approved documents from help', t => {
  const { app, temp, put, handle, load } = setup(t, 'production');
  const approved = {
    ...draft, status: 'approved', effectiveFrom: '2026-12-17', validUntil: '2026-12-18',
    documents: { offer: 'Текст договора', privacy: 'Текст политики', consent: 'Текст согласия' },
  };
  put(draft);
  assert.doesNotMatch(handle('start').text, /Ознакомьтесь с документами/);
  assert.equal(app.store.one("SELECT name FROM sqlite_master WHERE name='learning_legal_beta'"), undefined);
  assert.equal(target(handle('help'), /^legal$/), undefined);
  put({ ...approved, documents: docs }, 'legal-approved.json');
  assert.equal(load(), undefined);
  put({ ...approved, validUntil: '2026-12-17' }, 'legal-approved.json');
  assert.equal(load(), undefined);
  put({ ...approved, effectiveFrom: '2026-12-18' }, 'legal-approved.json');
  assert.equal(load(), undefined);
  put(approved, 'replacement.json');
  rmSync(join(temp, 'legal-approved.json'));
  symlinkSync(join(temp, 'replacement.json'), join(temp, 'legal-approved.json'));
  assert.equal(load(), undefined);
  rmSync(join(temp, 'legal-approved.json'));
  put(approved, 'legal-approved.json');
  assert.equal(target(handle('help'), /^legal$/), 'legal');
  const detail = handle('legal:privacy:1');
  assert.match(detail.text, /Версия 2026-12-17\.1 · действует с 2026-12-17/);
  assert.match(detail.text, /Текст политики/);
  assert.ok(!buttons(detail).some(b => /mark|continue/.test(b.callback_data)));
  assert.equal(handle('legal-beta:abcd:mark:offer'), undefined);
});
