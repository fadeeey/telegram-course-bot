import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateLiveTest } from '../src/runtime/live-test.mjs';
import { createLearningApplication } from '../src/learning/app.mjs';
import { paykeeperLearningLiveTestClient } from '../src/paykeeper.mjs';

const contract = { environment: 'staging', courseMode: 'learning', paymentMode: 'paykeeper-live-test' };
const env = { LEARNING_PAYMENT_MODE: 'paykeeper-live-test', PAYKEEPER_LIVE_TEST_CONFIRMED: '1', PAYKEEPER_LIVE_TEST_TELEGRAM_ID: '11', PAYKEEPER_TERMINAL_MODE: 'live', PAYKEEPER_FISCAL_PROFILE: 'service_full_no_vat', PAYKEEPER_TERMINAL_URL: 'https://merchant.example/', PAYKEEPER_API_LOGIN: 'fixture', PAYKEEPER_API_PASSWORD: 'fixture' };
test('live test rejects absent opt-in, invalid ID, conflicting settings and non-staging contexts', () => {
  assert.deepEqual(validateLiveTest(contract, env), { id: 11, origin: 'https://merchant.example' });
  for (const [key, value] of [['PAYKEEPER_LIVE_TEST_CONFIRMED',''], ['PAYKEEPER_LIVE_TEST_TELEGRAM_ID','0'], ['PAYKEEPER_LIVE_TEST_TELEGRAM_ID','11,12'], ['PAYKEEPER_API_PASSWORD',''], ['PAYKEEPER_TERMINAL_URL','http://merchant.example/'], ['PAYKEEPER_TERMINAL_URL','https://demo.paykeeper.ru/'], ['PAYKEEPER_SANDBOX_CONFIRMED','1'], ['PAYKEEPER_SANDBOX_PSTYPE','sbp'], ['PAYKEEPER_POST_SECRET','secret'], ['PAYKEEPER_FISCAL_PROFILE','']]) {
    assert.throws(() => validateLiveTest(contract, { ...env, [key]: value }));
  }
  for (const runId of ['', '../sbp', 'a b', 'a'.repeat(65), 'тест']) assert.throws(() => validateLiveTest(contract, { ...env, PAYKEEPER_LIVE_TEST_RUN_ID: runId }));
  assert.equal(validateLiveTest(contract, { ...env, PAYKEEPER_LIVE_TEST_RUN_ID: 'sbp-2' }).runId, 'sbp-2');
  assert.throws(() => validateLiveTest({ ...contract, environment: 'production' }, env));
  assert.throws(() => validateLiveTest({ ...contract, courseMode: 'demo' }, env));
  assert.throws(() => validateLiveTest({ ...contract, paymentMode: 'sandbox' }, env));
});

test('live payment is 100 rubles, requires matching provider proof and blocks other buyers', async () => {
  let invoice, invoiceId = 41, paymentId = 54, paymentAmount = '1.00', paymentStatus = 'success', refundAmount = '0.00'; const calls = [];
  const fetcher = async (target, options) => {
    const url = new URL(target); calls.push({ path: url.pathname, body: options.body?.toString() });
    let body;
    if (url.pathname === '/info/settings/token/') body = { token: 'fixture-token' };
    else if (url.pathname === '/change/invoice/preview/') { const form = new URLSearchParams(options.body); invoice = Object.fromEntries(form); invoiceId++; paymentId++; body = { invoice_id: String(invoiceId), invoice_url: `https://merchant.example/bill/${invoiceId}` }; }
    else if (url.pathname === '/info/invoice/byid/') body = { id: String(invoiceId), orderid: invoice.orderid, clientid: invoice.clientid, pay_amount: '100.00', paymentid: String(paymentId) };
    else if (url.pathname === '/info/payments/byid/') body = { id: String(paymentId), orderid: invoice.orderid, clientid: invoice.clientid, pay_amount: paymentAmount, status: paymentStatus, refund_amount: refundAmount };
    else if (url.pathname === '/info/receipts/bydate/') body = { receipts: [] };
    else throw new Error('unexpected fixture path ' + url.pathname);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = paykeeperLearningLiveTestClient({ terminal: env.PAYKEEPER_TERMINAL_URL, login: 'fixture', password: 'fixture', botUsername: 'test_bot', fiscalProfile: env.PAYKEEPER_FISCAL_PROFILE }, fetcher);
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, now: () => 1000000, config: { environment: 'paykeeper-live-test', standardPrice: 10000, amdPrice: 10000 }, payment: { mode: 'paykeeper-live-test', terminal: env.PAYKEEPER_TERMINAL_URL, method: '', client, fiscalProfile: env.PAYKEEPER_FISCAL_PROFILE, allowedOwner: 11 } });
  try {
    assert.equal(await app.handle(12, 'start'), undefined); assert.equal(calls.length, 0);
    await app.handle(11, 'start'); const offer = await app.handle(11, 'buy'); assert.doesNotMatch(offer.text, /Реальная оплата/); assert.match(offer.text, /Стоимость курса — 100 ₽/); assert.match(offer.text, /AMD Sports — 100 ₽/);
    await app.handle(11, 'checkout'); const order = app.store.pendingOrder(11); assert.equal(order.amount, 10000);
    await app.handle(11, 'buy-role:' + order.id + ':parent'); assert.match((await app.handle(11, 'provider-parent:' + order.id)).text, /телефон|email/i);
    await app.handle(11, 'input', 'owner@example.test'); await app.payments.reconcile();
    assert.equal(invoice.pay_amount, '100.00'); assert.equal(invoice.client_email, 'owner@example.test'); assert.match(invoice.service_name, /PKC/);
    assert.equal(calls.some(c => /pstype/.test(c.body ?? '')), false); assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
    const ready = await app.handle(11, 'provider-parent:' + order.id); assert.match(ready.text, /Счёт готов/);
    assert.equal(ready.reply_markup.inline_keyboard[0][0].url, 'https://merchant.example/bill/42');
    const stored = app.store.one('SELECT * FROM learning_provider_invoices'); await assert.rejects(app.payments.issue(12, order.id, 'parent'));
    await assert.rejects(app.payments.notify(new URLSearchParams({ id: '55', sum: '100.00', key: '0'.repeat(32) })));
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
    paymentAmount = '100.00'; await app.payments.refresh(11, order.id); assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 1);
    assert.equal(stored.amount, 10000);
    const firstEnrollment = app.family.access(11); assert.equal(firstEnrollment.order_id, order.id);
    const oldInvite = app.family.createInvite(11);
    paymentStatus = 'refunded'; refundAmount = '50.00'; await app.payments.refresh(11, order.id);
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    assert.match((await app.handle(11, 'buy')).text, /Курс уже открыт/);
    refundAmount = 'unknown'; await assert.rejects(app.payments.refresh(11, order.id));
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    paymentStatus = 'refunded'; refundAmount = '100.00'; await app.payments.refresh(11, order.id);
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'refunded');
    assert.equal(app.family.access(11), undefined);
    const next = await app.handle(11, 'buy'); assert.match(next.text, /Стоимость курса — 100 ₽/);
    await app.handle(11, 'checkout'); const second = app.store.pendingOrder(11);
    assert.notEqual(second.id, order.id); assert.equal(second.amount, 10000);
    await app.handle(11, 'buy-role:' + second.id + ':parent'); await app.handle(11, 'provider-parent:' + second.id);
    await app.handle(11, 'input', 'owner@example.test'); paymentStatus = 'success'; refundAmount = '0.00';
    await app.payments.reconcile();
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', second.id).status, 'paid');
    assert.equal(app.family.access(11).order_id, second.id);
    assert.notEqual(app.family.access(11).id, firstEnrollment.id);
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 2);
    app.store.observe({ id: 12 }); assert.throws(() => app.family.request(12, oldInvite.token));
    assert.ok(app.family.createInvite(11));
  } finally { app.close(); }
});

test('live queue refuses unrelated owners and amounts before issuing an invoice', async () => {
  let requests = 0;
  const client = { createInvoice: async () => { requests++; throw Error('unexpected'); }, findInvoices: async () => { requests++; return []; } };
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, now: () => 1000000, config: { environment: 'paykeeper-live-test', standardPrice: 10000, amdPrice: 10000 }, payment: { mode: 'paykeeper-live-test', terminal: env.PAYKEEPER_TERMINAL_URL, method: '', client, fiscalProfile: env.PAYKEEPER_FISCAL_PROFILE, allowedOwner: 11 } });
  try {
    app.store.observe({ id: 12 }); const other = app.store.checkout(12, { buyerRole: 'parent' });
    assert.throws(() => app.payments.reserve(12, other.id, 'parent'));
    app.store.observe({ id: 11 }); app.store.config.standardPrice = 9999; const wrong = app.store.checkout(11, { buyerRole: 'parent' });
    assert.throws(() => app.payments.reserve(11, wrong.id, 'parent'));
    await app.payments.reconcile(); assert.equal(requests, 0);
  } finally { app.close(); }
});

test('live AMD checkout reserves the same fixed amount', async () => {
  const client = { createInvoice: async () => { throw Error('unexpected'); } };
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, config: { environment: 'paykeeper-live-test', standardPrice: 10000, amdPrice: 10000 }, payment: { mode: 'paykeeper-live-test', terminal: env.PAYKEEPER_TERMINAL_URL, method: '', client, fiscalProfile: env.PAYKEEPER_FISCAL_PROFILE, allowedOwner: 11 } });
  try {
    app.store.createPromo({ code: 'AMD-TEST', campaign: 'fixture' }); await app.handle(11, 'start');
    await app.handle(11, 'payment-options'); await app.handle(11, 'promo');
    const screen = await app.handle(11, 'input', 'AMD-TEST'); assert.match(screen.text, /100 ₽/);
    const order = app.store.pendingOrder(11); assert.equal(order.category, 'amd'); assert.equal(order.amount, 10000);
  } finally { app.close(); }
});

test('independent live profiles generate distinct provider order references', () => {
  const options={secret:'fixture',botId:1,config:{environment:'paykeeper-live-test',standardPrice:10000,amdPrice:10000},payment:{mode:'paykeeper-live-test',terminal:env.PAYKEEPER_TERMINAL_URL,method:'',client:{},fiscalProfile:env.PAYKEEPER_FISCAL_PROFILE,allowedOwner:11}};
  const apps=[createLearningApplication(':memory:',options),createLearningApplication(':memory:',options)];
  try {
    const refs=apps.map(app=>{app.store.observe({id:11});const order=app.store.checkout(11,{buyerRole:'parent'});return app.payments.reserve(11,order.id,'parent').ref;});
    assert.match(refs[0],/^KURS-[0-9a-f-]{36}$/);assert.notEqual(refs[0],refs[1]);
  } finally {for(const app of apps)app.close();}
});

test('second tester is an independent opt-in for the named staging bot', () => {
  const staging = { ...contract, bot: { username: 'MyCourseTestRoomBot' } };
  const optIn = { ...env, PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID: '54', PAYKEEPER_LIVE_TEST_GUEST_ID: '55' };
  assert.deepEqual(validateLiveTest(staging, optIn), { id: 11, testerId: 54, guestId: 55, origin: 'https://merchant.example' });
  assert.throws(() => validateLiveTest(contract, optIn));
  for (const id of ['', '11', '55', '54,56', '0', '054']) {
    assert.throws(() => validateLiveTest(staging, { ...optIn, PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID: id }));
  }
  assert.throws(() => validateLiveTest({ ...staging, environment: 'production' }, optIn));
});
