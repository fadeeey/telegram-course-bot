import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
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

function setup(t, environment, username = 'MyCourseTestRoomBot', options = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'course-legal-'));
  const load = createLegalDocuments({ environment }, join(temp, 'deploy-contract.json'), () => day);
  const app = createLearningApplication(':memory:', { secret: 'legal-fixture', username, legalDocuments: load, ownerIds: new Set([42, 43]), ...options });
  t.after(() => { app.close(); rmSync(temp, { recursive: true, force: true }); });
  const put = (bundle, file = 'legal-drafts.json') => writeFileSync(join(temp, file), JSON.stringify(bundle), { mode: 0o600 });
  const handle = (action, id = 42, context = privateChat(id)) => app.handle(id, action, undefined, context);
  return { app, temp, put, handle, load };
}

const consentText = 'Персональные данные\n\nОзнакомьтесь с политикой обработки персональных данных и отдельным согласием на обработку персональных данных.';
const offerText = /^Условия участия\n\nПеред (?:оплатой|бесплатной активацией) ознакомьтесь с договором-офертой и подтвердите принятие его условий\.$/;
const confirm = view => buttons(view)[0].callback_data;
const history = app => app.store.all('SELECT * FROM beta_choices ORDER BY decided_at,rowid');
function register(handle, view) {
  return handle(confirm(view));
}

test('staging registration prompts before observing an account and never imports old mock flags', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  // A v2 preview row had flags, but provided no independent timestamp or document version.
  app.store.db.exec(`CREATE TABLE learning_legal_beta(owner_id INTEGER, revision TEXT, flags INTEGER, continued INTEGER);
    INSERT INTO learning_legal_beta VALUES (42,'old',7,1);`);
  const view = handle('start');
  assert.ok(view.text.startsWith(consentText));
  assert.match(view.text,/Как тебя зовут/);
  assert.deepEqual(buttons(view).map(b => b.text), ['Разрешаю и укажу имя','Пропустить']);
  assert.deepEqual(view.entities.map(entity => view.text.slice(entity.offset, entity.offset + entity.length)), [
    'политикой обработки персональных данных','отдельным согласием на обработку персональных данных',
  ]);
  assert.deepEqual(view.link_preview_options, { is_disabled: true });
  assert.equal(app.store.account(42), undefined);
  assert.deepEqual(history(app), []);
  const welcome = register(handle,view);
  assert.match(welcome.text, /Психология в горных лыжах/);
  assert.ok(app.store.account(42));
  assert.deepEqual(history(app).map(row => row.purpose), ['profile','privacy']);
  assert.ok(Number.isInteger(history(app)[0].decided_at));
  assert.match(history(app)[0].revision, /^[a-f0-9]{64}$/);
  assert.notEqual(handle('start').text, consentText);
  handle(confirm(view));
  assert.equal(history(app).length, 2);
});

test('links and typed messages never grant profile access, skip preserves the lesson and settings allow opting in', t => {
  const {app,put,handle}=setup(t,'staging','MyCourseTestRoomBot',{media:new Map([['lesson-1',{}]])});
  put(draft);
  const input = text => app.handle(42,'input',text,{...privateChat(42),user:{id:42,first_name:'Тестер'}});
  const first=handle('start');
  assert.deepEqual(first.entities.map(e=>e.url),['https://www.sosnina27.ru/privacy/','https://www.sosnina27.ru/consent/']);
  const retry=input('Помогите');
  assert.match(retry.text,/Как тебя зовут/);
  assert.deepEqual(history(app),[]);
  assert.equal(app.store.account(42),undefined);
  assert.match(handle(confirm(first)).text,/устарело/);
  const intro=handle(target(retry,/:decline:/));
  assert.match(intro.text,/Привет! Я Нина/);
  assert.equal(history(app).find(row=>row.purpose==='profile').allowed,0);
  assert.equal(app.store.account(42).name,null);
  assert.doesNotMatch(handle('start').text,/Как тебя зовут/);
  const rules=handle('demo:about');
  assert.match(rules.text,/^Как проходить курс/);
  const video=handle(confirm(rules));
  assert.equal(video.clip,'lesson-1');
  assert.equal(target(video,/^about$/),'about');
  assert.equal(handle('demo').clip,'lesson-1');
  assert.equal(app.store.account(42).name,null);
  const edit=handle('account-name');
  assert.match(handle(confirm(edit)).text,/Как обращаться/);
  input('Лена');
  assert.equal(history(app).find(row=>row.purpose==='profile').allowed,1);
  assert.equal(app.store.one('SELECT address FROM learning_address WHERE account_id=42').address,'Лена');
});

test('both policy and profile revision must still match when choosing a name',t=>{
  const {app,put,handle}=setup(t,'staging');
  put(draft);
  const first=handle('start');
  put({...draft,documents:{...docs,privacy:docs.privacy+' Правка.'}});
  const revised=handle(confirm(first));
  assert.match(revised.text,/Как тебя зовут/);
  assert.deepEqual(history(app),[]);
  const intro=handle(confirm(revised));
  assert.match(intro.text,/Привет! Я Нина/);
  assert.match(intro.text,/Напиши имя/);
  const home=app.handle(42,'input','Лена',privateChat(42));
  assert.match(home.text,/Приятно познакомиться, Лена/);
  assert.doesNotMatch(handle('start').text,/Как тебя зовут/);
});

test('the private documents command works before consent and links upload full protected files without assent', async t => {
  const { app, put } = setup(t, 'staging');
  put(draft);
  const calls = [];
  const navigation = new Map();
  let nextMessageId = 100;
  const dialog = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    return { message_id: ++nextMessageId };
  }, 'MyCourseTestRoomBot', new Blob(), navigation, { learning: true, courseFlow: app.handle });
  const command = (text, id = 42) => dialog({ message: { ...privateChat(id), text, from: { id } } });
  await command('/documents');
  const active = navigation.get(42);
  const entry = calls.at(-1).body;
  assert.equal(entry.protect_content, true);
  assert.deepEqual(entry.link_preview_options, { is_disabled: true });
  for (const [index, id] of ['privacy', 'consent', 'offer'].entries()) {
    const { type, url } = entry.entities[index];
    assert.equal(type, 'text_link');
    assert.equal(url, 'https://www.sosnina27.ru/' + id + '/');
    // Old messages still contain Telegram deep links.
    const tag = createHash('sha256').update(JSON.stringify([draft.version,...Object.values(docs)])).digest('hex').slice(0,20);
    const payload = 'legal_beta_' + tag + '_' + id;
    await command('/start ' + payload);
    const sent = calls.at(-1);
    assert.equal(sent.method, 'sendDocument');
    assert.equal(sent.body.get('chat_id'), '42');
    assert.equal(sent.body.get('protect_content'), 'true');
    assert.equal(await sent.body.get('legal_0').text(), docs[id]);
    assert.equal(navigation.get(42), active);
  }
  await command('/start legal_beta_00000000000000000000_privacy', 7);
  assert.equal(calls.filter(x => x.method === 'sendDocument').length, 3);

  await dialog({ callback_query: {
    id: 'files', from: { id: 42 }, data: target(entry, /:files$/),
    message: { message_id: active, chat: privateChat(42).chat, has_protected_content: true },
  } });
  const album = calls.find(x => x.method === 'sendMediaGroup');
  assert.equal(JSON.parse(album.body.get('media')).length, 3);
  assert.equal(album.body.get('protect_content'), 'true');
  assert.equal(navigation.get(42), active);
  assert.deepEqual(history(app), []);
  assert.equal(app.store.account(42), undefined);
});

test('offer is confirmed for the selected order only and stale revisions cannot issue payment', t => {
  const { app, put, handle } = setup(t, 'staging');
  put({ ...draft, versions: { offer: 'offer-1' } });
  register(handle,handle('start'));
  handle('checkout');
  const order = app.store.pendingOrder(42);
  assert.ok(order);
  assert.equal(history(app).some(x=>x.purpose==='offer'),false);
  handle('buy-role:' + order.id + ':athlete');
  const terms = handle('pay-athlete:' + order.id);
  assert.match(terms.text,offerText);
  assert.equal(terms.entities[0].url,'https://www.sosnina27.ru/offer/');
  assert.deepEqual(buttons(terms).map(b=>b.text),['Принимаю условия']);
  assert.deepEqual(terms.entities.map(entity=>terms.text.slice(entity.offset,entity.offset+entity.length)),['договором-офертой']);
  assert.equal(terms.link_preview_options.is_disabled,true);
  assert.match(handle(confirm(terms),43).text,/устарело/);
  put({ ...draft, versions: { offer:'offer-2' } });
  const refreshed=handle(confirm(terms));
  assert.match(refreshed.text,offerText);
  assert.equal(history(app).some(x=>x.purpose==='offer'),false);
  assert.equal(app.store.one('SELECT count(*) n FROM payments').n,0);
  assert.match(handle(confirm(terms)).text,/устарело/);
  handle(confirm(refreshed));
  assert.equal(history(app).filter(x=>x.purpose==='offer').length,1);
  assert.equal(app.store.one('SELECT count(*) n FROM orders').n,1);
});

test('direct provider callbacks, a stale contact form and reserved invoice retries require current assent', async t => {
  let created = 0;
  const client = {
    createInvoice: async invoice => {
      created++;
      assert.equal(invoice.email, 'fixture@example.invalid');
      return { id: '123', url: 'https://terminal.example.invalid/bill/123' };
    },
  };
  const payment = { mode: 'paykeeper-live-test', terminal: 'https://terminal.example.invalid/', client,
    method: '', fiscalProfile: 'service_full_no_vat', allowedOwner: 42 };
  const { app, put, handle } = setup(t, 'staging', 'MyCourseTestRoomBot', {
    payment, now: () => day, config: { standardPrice: 10000 },
  });
  put(draft);
  app.store.observe({ id: 42 });
  const order = app.store.checkout(42, { buyerRole: 'athlete' });
  assert.throws(() => app.payments.reserve(42, order.id, 'athlete'), /Подтвердите условия/);
  const old = 'provider-athlete:' + order.id + ':old';
  const registration = handle(old);
  assert.equal(registration.text, consentText);
  assert.match(register(handle,registration).text, offerText);
  app.store.run("INSERT INTO learning_forms VALUES (42,'payment-contact',?,?)",
    JSON.stringify({ orderId: order.id, role: 'athlete' }), day + 120000);
  const stale = app.handle(42, 'input', 'fixture@example.invalid', privateChat(42));
  assert.match(stale.text, offerText);
  assert.ok(!JSON.stringify(app.store.all('SELECT * FROM beta_steps')).includes('fixture@example.invalid'));
  assert.equal(app.store.all('SELECT * FROM learning_provider_invoices').length, 0);
  assert.match(handle(confirm(stale)).text, /Введите email или телефон для чека/);
  app.handle(42, 'input', 'fixture@example.invalid', privateChat(42));
  handle(old);
  const before = app.store.one('SELECT ref,issue_attempted FROM learning_provider_invoices WHERE order_id=?', order.id);
  assert.equal(before.issue_attempted, 0);
  assert.equal(app.store.all('SELECT * FROM learning_provider_invoices').length, 1);
  assert.equal(app.store.all('SELECT * FROM learning_provider_contacts').length, 1);

  put({ ...draft, versions: { offer: 'offer-2' } });
  await app.payments.reconcile();
  assert.equal(created, 0);
  assert.equal(app.store.one('SELECT issue_attempted FROM learning_provider_invoices WHERE ref=?', before.ref).issue_attempted, 0);
  const retry = handle(old);
  assert.match(retry.text, offerText);
  handle(confirm(retry));
  await app.payments.reconcile();
  assert.equal(created, 1);
  assert.equal(app.store.all('SELECT * FROM learning_provider_invoices').length, 1);
  assert.equal(app.store.one('SELECT ref FROM learning_provider_invoices WHERE order_id=?', order.id).ref, before.ref);
});

test('direct free activation waits for offer assent and remains idempotent', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  app.store.observe({ id: 42 });
  app.store.createPromo({ code: 'LEGAL-FREE', campaign: 'Fixture', kind: 'group', limit: 1, percent: 100 });
  const order = app.store.checkout(42, { code: 'LEGAL-FREE', buyerRole: 'athlete' });
  const activate = 'activate-athlete:' + order.id;
  const privacy = handle(activate);
  const terms = register(handle,privacy);
  assert.match(terms.text, offerText);
  assert.equal(app.store.account(42).deleted_at, null);
  assert.equal(app.store.all('SELECT * FROM enrollments').length, 0);
  assert.equal(app.store.all('SELECT * FROM payments').length, 0);
  const card=handle(confirm(terms));
  assert.equal(target(card,/^activate-/), activate);
  assert.equal(app.store.all('SELECT * FROM enrollments').length,0);
  handle(activate);
  handle(activate);
  assert.equal(app.store.all('SELECT * FROM enrollments').length, 1);
  assert.equal(app.store.all('SELECT * FROM payments').length, 0);
});

test('existing paid access survives new versions and a separate consent only reopens when its documents change', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  app.store.observe({ id: 42 });
  const order = app.store.checkout(42, { buyerRole: 'athlete' });
  app.store.pay(42, order.id);
  const orders = app.store.all('SELECT * FROM orders');
  assert.notEqual(handle('course').text, consentText);
  assert.notEqual(handle('provider-athlete:' + order.id).text, offerText);
  assert.match(handle('start', 42, { chatType: 'group', chat: { id: 42, type: 'group' } }).text, /недоступны/);
  register(handle,handle('start'));
  put({ ...draft, documents: { ...docs, offer: docs.offer + '\nПравка оферты.' } });
  assert.notEqual(handle('start').text, consentText);
  put({ ...draft, documents: { ...docs, privacy: docs.privacy + '\nПравка политики.' } });
  assert.equal(handle('start').text, consentText);
  assert.deepEqual(app.store.all('SELECT * FROM orders'), orders);
});

test('another staging bot never enables the owner preview', t => {
  const { app, put, handle } = setup(t, 'staging', 'UnrelatedFixtureBot');
  put(draft);
  assert.notEqual(handle('start').text, consentText);
  assert.equal(app.store.one("SELECT name FROM sqlite_master WHERE name='learning_beta_assent'"), undefined);
});

test('production ignores the staging bundle and serves only current approved documents from help', t => {
  const { app, temp, put, handle, load } = setup(t, 'production');
  const approved = {
    ...draft, status: 'approved', effectiveFrom: '2026-12-17', validUntil: '2026-12-18',
    documents: { offer: 'Текст договора', privacy: 'Текст политики', consent: 'Текст согласия' },
  };
  put(draft);
  assert.doesNotMatch(handle('start').text, /Ознакомьтесь с документами/);
  assert.equal(app.store.one("SELECT name FROM sqlite_master WHERE name='learning_beta_assent'"), undefined);
  assert.equal(target(handle('help'), /^legal$/), 'legal');
  assert.match(handle('legal').text, /Документы сейчас недоступны/);
  assert.equal(handle('documents').text, handle('legal').text);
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
  const fromSettings = handle('legal-settings');
  const page = handle(target(fromSettings, /^legal-settings:privacy:/));
  assert.match(page.text, /Текст политики/);
  assert.equal(target(page, /^legal-settings$/), 'legal-settings');
  assert.equal(target(fromSettings, /^settings-course$/), 'settings-course');
  const detail = handle('legal:privacy:1');
  assert.match(detail.text, /Версия 2026-12-17\.1 · действует с 2026-12-17/);
  assert.match(detail.text, /Текст политики/);
  assert.ok(!buttons(detail).some(b => /mark|continue/.test(b.callback_data)));
  assert.equal(handle('legal-beta:abcd:mark:offer'), undefined);
});

test('two staging testers give separate assent and get separate fixed-amount invoices', async t => {
  const submitted = [];
  const terminal = 'https://terminal.example.invalid';
  const client = {
    createInvoice: async invoice => {
      submitted.push(invoice);
      const id = String(123 + submitted.length);
      return { id, url: terminal + '/bill/' + id };
    },
  };
  const payment = { mode: 'paykeeper-live-test', terminal, client, method: '',
    fiscalProfile: 'service_full_no_vat', allowedOwner: 42, additionalAllowedOwner: 54 };
  const { app, put } = setup(t, 'staging', 'MyCourseTestRoomBot', {
    payment, now: () => day, config: { standardPrice: 10000 },
  });
  put(draft);
  const act = (id, action, input) => app.handle(id, action, input, { ...privateChat(id), user: { id } });
  assert.equal(app.handle(54, 'start', undefined, { ...privateChat(54), user: { id: 42 } }), undefined);
  assert.equal(act(55, 'start'), undefined);
  for (const id of [42, 54]) {
    const registration = act(id, 'start');
    assert.ok(registration.text.startsWith(consentText));
    register(action=>act(id,action),registration);
    act(id,'checkout');
    const order = app.store.pendingOrder(id);
    assert.equal(order.amount, 10000);
    await act(id, 'buy-role:' + order.id + ':athlete');
    const offer = await act(id, 'provider-athlete:' + order.id);
    assert.match(offer.text,offerText);
    const contact = await act(id,confirm(offer));
    assert.match(contact.text, /Введите email или телефон для чека/);
    await act(id, 'input', 'fixture-' + id + '@example.invalid');
  }
  assert.match((await act(54, 'admin')).text, /только владельцу/);
  assert.match((await act(42, 'admin')).text, /Панель владельца/);
  app.outbox.enqueue({ key: 'unrelated', recipient: 55, kind: 'reply', dueAt: day - 1 });
  await app.payments.reconcile();
  assert.deepEqual(submitted.map(i => [i.owner_id, i.amount, i.currency]), [[42, 10000, 'RUB'], [54, 10000, 'RUB']]);
  assert.notEqual(submitted[0].ref, submitted[1].ref);
  assert.equal(app.store.all('SELECT id FROM enrollments').length, 0);
  const recipients = [];
  await app.outbox.tick(async (_method, params) => { recipients.push(params.chat_id); }, app.prepareNotice);
  assert.deepEqual(recipients.sort(), [42, 54]);
  assert.equal(app.store.one("SELECT attempts FROM outbox WHERE key='unrelated'").attempts, 0);
});

test('traffic attribution waits for registration and remains fixed after registration', t => {
  const { app, put, handle } = setup(t, 'staging');
  put(draft);
  const key = 'b'.repeat(32);
  app.store.run('INSERT INTO learning_sources VALUES(?,?,?,NULL)', key, 'Тест', day);
  const consent = app.handle(42, 'start', 'src_' + key, privateChat(42));
  assert.ok(consent.text.startsWith(consentText));
  assert.equal(app.store.account(42), undefined);
  register(handle,consent);
  assert.equal(app.store.account(42).source, key);
  handle('start');
  assert.equal(app.store.account(42).source, key);
});

test('production uses approved website documents in private registration, menu and settings',t=>{
  const {app,put,handle}=setup(t,'production','MyCourseRoomBot');
  put(draft);
  assert.match(handle('start',81).text,/недоступны/);
  put({...draft,status:'approved',effectiveFrom:'2026-12-17',validUntil:'2026-12-18',
    documents:{privacy:'Политика',consent:'Согласие',offer:'Оферта'}},'legal-approved.json');
  const urls=['privacy','consent','offer'].map(id=>'https://www.sosnina27.ru/'+id+'/');
  const first=handle('start',81);
  assert.deepEqual(first.entities.map(e=>e.url),urls.slice(0,2));
  for (const action of ['documents','legal','legal-settings']) {
    const view=handle(action,81);
    assert.deepEqual(view.entities.map(e=>e.url),urls);
    assert.equal(view.link_preview_options.is_disabled,true);
    assert.equal(handle(target(view,/:files$/),81).legalFiles.length,3);
  }
  assert.equal(app.store.account(81),undefined);
  assert.equal(handle('documents',81,{chatType:'group'}).entities,undefined);
  handle(confirm(first),81);
  assert.ok(app.store.account(81));
  handle('checkout',81);
  const order=app.store.pendingOrder(81);
  handle('buy-role:'+order.id+':parent',81);
  const terms=handle('pay-parent:'+order.id,81);
  assert.match(terms.text,offerText);
  assert.equal(terms.entities[0].url,'https://www.sosnina27.ru/offer/');
  assert.equal(app.store.one("SELECT count(*) n FROM beta_choices WHERE purpose='offer'").n,0);
});

test('production queue checks the actual buyer with approved terms, continues past stale orders and delivers once', async t => {
  let now = day, paid = false;
  const sent = [];
  const terminal = 'https://merchant.example';
  const client = {
    async createInvoice(row) {
      sent.push(row);
      return {id: '441', url: terminal + '/bill/441'};
    },
    async invoice() {
      const row = sent[0];
      return {id:'441', orderid:row.ref, clientid:row.client, pay_amount:'3999.00', paymentid:paid?'501':null};
    },
    async payment() {
      const row = sent[0];
      return {id:'501', orderid:row.ref, clientid:row.client, pay_amount:'3999.00', status:'success', refund_amount:'0.00'};
    },
  };
  const payment = {mode:'paykeeper-live', terminal, client, method:'', fiscalProfile:'service_full_no_vat'};
  const {app, put} = setup(t, 'production', 'MyCourseRoomBot', {
    payment, now:()=>now, config:{environment:'paykeeper-live'},
  });
  const approve = offer => put({...draft, status:'approved', effectiveFrom:'2026-12-17', validUntil:'2026-12-18',
    documents:{privacy:'Политика',consent:'Согласие',offer}},'legal-approved.json');
  async function queue(id) {
    const act = (action,input) => app.handle(id,action,input,{...privateChat(id),user:{id}});
    await act(confirm(await act('start')));
    await act('checkout');
    const order = app.store.pendingOrder(id);
    await act('buy-role:' + order.id + ':athlete');
    const terms = await act('provider-athlete:' + order.id);
    assert.match(terms.text,offerText);
    await act(confirm(terms));
    await act('input','fixture@example.invalid');
  }
  approve('Оферта 1');
  await app.payments.reconcile();
  await queue(61);
  now += 1000;
  approve('Оферта 2');
  await queue(62);
  await app.payments.reconcile();
  assert.deepEqual(sent.map(row=>row.owner_id),[62]);
  assert.equal(app.store.one('SELECT issue_attempted FROM learning_provider_invoices WHERE owner_id=61').issue_attempted,0);
  assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,0);
  now += 16000;
  paid = true;
  await app.payments.reconcile();
  await app.payments.refresh(62,sent[0].order_id);
  assert.equal(sent.length,1);
  assert.equal(app.store.one('SELECT count(*) n FROM payments').n,1);
  assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,1);
  assert.equal(app.family.access(62).order_id,sent[0].order_id);
  assert.equal(app.family.access(61),undefined);
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment'").n,1);
});
