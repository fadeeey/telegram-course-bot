import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLearningApplication } from '../src/learning/app.mjs';
import { createLegalDocuments } from '../src/learning/legal.mjs';

const day = Date.parse('2026-12-17T12:00Z');
const privateChat = id => ({ chatType: 'private', chat: { id, type: 'private' } });
const docs = Object.fromEntries([
  ['offer', 'public_offer'], ['privacy', 'privacy_policy'], ['consent', 'personal_data_consent'],
].map(([id, name]) => [id, readFileSync(new URL('../docs/legal/' + name + '.md', import.meta.url), 'utf8')]));
const draft = { format: 1, status: 'draft', version: '2026-12-17.1', documents: docs };
const buttons = screen => screen.reply_markup.inline_keyboard.flat();
const target = (view, pattern) => buttons(view).find(b => pattern.test(b.callback_data))?.callback_data;

function setup(t, environment) {
  const temp = mkdtempSync(join(tmpdir(), 'course-legal-'));
  const load = createLegalDocuments({ environment }, join(temp, 'deploy-contract.json'), () => day);
  const app = createLearningApplication(':memory:', { secret: 'legal-fixture', legalDocuments: load, ownerIds: new Set([42, 43]) });
  t.after(() => { app.close(); rmSync(temp, { recursive: true, force: true }); });
  const put = (bundle, file = 'legal-drafts.json') => writeFileSync(join(temp, file), JSON.stringify(bundle), { mode: 0o600 });
  const handle = (action, id = 42, context = privateChat(id)) => app.handle(id, action, undefined, context);
  return { app, temp, put, handle, load };
}

test('the first owner start shows three separate documents before onboarding', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  let view = handle('start');
  assert.match(view.text, /Ознакомьтесь с документами, чтобы продолжить/);
  assert.doesNotMatch(view.text, /черновик|тест|акцепт/i);
  assert.deepEqual(buttons(view).map(b => b.text.replace(/^📄 /u, '')), [
    'Политика обработки персональных данных', 'Согласие на обработку персональных данных', 'Договор-оферта',
  ]);
  assert.equal(app.store.account(42), undefined);
  for (const [id, label] of [
    ['privacy', 'Ознакомился с политикой'],
    ['consent', 'Согласен на обработку персональных данных'],
    ['offer', 'Принимаю оферту'],
  ]) {
    assert.equal(target(view, /:continue$/), undefined);
    const open = target(view, new RegExp(':' + id + ':1$'));
    let page = handle(open);
    assert.ok(page.text.includes(docs[id].split('\n')[0]));
    assert.deepEqual(page.link_preview_options, { is_disabled: true });
    while (!target(page, /:mark:/)) {
      const next = buttons(page).find(b => b.text.includes('Далее'));
      assert.ok(next, 'missing a next page before confirmation');
      assert.ok(page.text.length <= 4096);
      page = handle(next.callback_data);
    }
    const confirmation = buttons(page).find(b => b.callback_data.includes(':mark:'));
    assert.ok(confirmation.text.includes(label));
    view = handle(confirmation.callback_data);
    assert.match(buttons(view).find(b => b.callback_data.endsWith(':' + id + ':1')).text, /^✓ /u);
  }
  const go = target(view, /:continue$/);
  assert.ok(go);
  assert.equal(app.store.one('SELECT flags FROM learning_legal_beta WHERE owner_id=42').flags, 7);
  assert.equal(app.store.account(42), undefined);
  const welcome = handle(go);
  assert.match(welcome.text, /Психология в горных лыжах/);
  assert.ok(app.store.account(42));
  assert.equal(app.store.one('SELECT continued FROM learning_legal_beta WHERE owner_id=42').continued, 1);
  assert.doesNotMatch(handle('start').text, /Ознакомьтесь с документами/);
  assert.equal(app.store.all('SELECT * FROM learning_rules_acceptance').length, 0);
});

test('staging mock is private, isolated by owner and exact document revision', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  app.store.observe({ id: 42 });
  const order = app.store.checkout(42, { buyerRole: 'athlete' });
  app.store.pay(42, order.id);
  const progressBefore = app.store.all('SELECT * FROM block_progress');
  const ordersBefore = app.store.all('SELECT * FROM orders');
  assert.doesNotMatch(handle('start', 1).text, /Ознакомьтесь с документами/);
  assert.doesNotMatch(handle('start', 42, { chatType: 'group', chat: { id: 42, type: 'group' } }).text, /Ознакомьтесь с документами/);
  let view = handle('start');
  const first = target(view, /:consent:1$/);
  const root = first.replace(/:consent:1$/, '');
  const mark = root + ':mark:consent';
  for (const [id, context] of [[1, privateChat(1)], [42, privateChat(43)]]) {
    assert.match(handle(mark, id, context).text, /недоступны/);
  }
  assert.equal(app.store.all('SELECT * FROM learning_legal_beta').length, 0);
  handle(mark);
  assert.doesNotMatch(buttons(handle('start', 43)).find(b => b.callback_data.endsWith(':consent:1')).text, /^✓ /u);
  assert.equal(target(handle(root + ':continue'), /:continue$/), undefined);
  for (const id of ['offer', 'privacy']) view = handle(root + ':mark:' + id);
  handle(target(view, /:continue$/));
  assert.deepEqual(app.store.all('SELECT * FROM orders'), ordersBefore);
  assert.deepEqual(app.store.all('SELECT * FROM block_progress'), progressBefore);

  put({ ...draft, documents: { ...docs, consent: docs.consent + '\nДополнительный абзац.' } });
  assert.match(handle('start').text, /Ознакомьтесь с документами/);
  assert.match(handle(mark).text, /недоступны/);
  assert.equal(app.store.all('SELECT * FROM learning_legal_beta').length, 1);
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
