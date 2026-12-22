import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLearningApplication } from '../src/learning/app.mjs';
import { createLearningPaymentServer } from '../src/learning/payment-server.mjs';

const secret = 'notice-secret';
const md5 = x => createHash('md5').update(x).digest('hex');
function setup(path, now = () => 1000000, onTiming) {
  let invoice, payment, sequence = 41;
  const client = { async createInvoice(value) { invoice = value; const id = String(++sequence); return { id, url: 'https://sandbox.example/bill/' + id }; },
    async findInvoices() { return []; }, linkFor: id => 'https://sandbox.example/bill/' + id,
    async invoice() { return { id: '42', orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), paymentid: payment?.id }; },
    async payment() { return payment; } };
  const app = createLearningApplication(path, { secret: 'local', botId: 1, now, payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', client, secret, onTiming } });
  return { app, client, setInvoice: v => invoice = v, setPayment: v => payment = v };
}
function notice(invoice, id = '55', sum = (invoice.amount / 100).toFixed(2)) {
  return new URLSearchParams({ id, orderid: invoice.ref, clientid: invoice.client, invoice_id: invoice.invoice, sum,
    key: md5(id + sum + invoice.client + invoice.ref + secret) });
}
function snapshot(invoice, status = 'success', refund = '0.00') {
  return { id: '55', orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), status, refund_amount: refund };
}
async function prepare(app, id = 10) {
  await app.handle(id, 'start'); await app.handle(id, 'checkout');
  const order = app.store.pendingOrder(id); await app.handle(id, 'buy-role:' + order.id + ':parent');
  await app.handle(id, 'provider-parent:' + order.id);
  await app.payments.reconcile();
  const result = await app.handle(id, 'provider-parent:' + order.id);
  return { order, result, invoice: app.store.one('SELECT * FROM learning_provider_invoices WHERE order_id=?', order.id) };
}
test('sandbox payment through Telegram action and signed loopback callback is durable and idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'learning-payment-')); const path = join(dir, 'db');
  let { app, setPayment, setInvoice } = setup(path); const { order, result, invoice } = await prepare(app);
  assert.equal(result.reply_markup.inline_keyboard[0][0].url, 'https://sandbox.example/bill/42');
  setPayment(snapshot(invoice)); const server = createLearningPaymentServer(app.payments); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/payments/paykeeper/notify`;
  const send = form => fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
  const bad = notice(invoice); bad.set('key', '0'.repeat(32)); assert.equal((await send(bad)).status, 403);
  const responses = await Promise.all([send(notice(invoice)), send(notice(invoice))]); assert.deepEqual(responses.map(r => r.status), [200, 200]);
  assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 1);
  await new Promise(r => server.close(r)); app.close();
  ({ app, setPayment, setInvoice } = setup(path)); setInvoice(invoice); setPayment(snapshot(invoice));
  assert.match(await app.payments.notify(notice(invoice)), /^OK /); assert.equal(app.store.one('SELECT count(*) n FROM payments').n, 1);
  setPayment(snapshot(invoice, 'refunded', (invoice.amount / 100).toFixed(2))); await app.payments.refresh(10, order.id);
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'refunded');
  assert.equal(app.store.one("SELECT count(*) n FROM learning_provider_checks WHERE outcome='refunded'").n, 1);
  app.close(); rmSync(dir, { recursive: true, force: true });
});
test('late, cancelled and mismatched provider payments are retained without access', async () => {
  let clock = 1000000; const { app, setPayment } = setup(':memory:', () => clock);
  const a = await prepare(app, 10); setPayment({ ...snapshot(a.invoice), pay_amount: '1.00' });
  await assert.rejects(app.payments.notify(notice(a.invoice))); assert.equal(app.store.one("SELECT outcome FROM learning_provider_checks").outcome, 'provider_mismatch');
  app.store.checkout(10, { cancel: a.order.id }); setPayment(snapshot(a.invoice)); await assert.rejects(app.payments.notify(notice(a.invoice)));
  const b = await prepare(app, 11); clock = b.invoice.expires_at + 1; setPayment(snapshot(b.invoice)); await assert.rejects(app.payments.notify(notice(b.invoice)));
  assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
  assert.equal(app.store.one("SELECT count(*) n FROM learning_provider_checks WHERE outcome='order_inactive_or_changed'").n, 2); app.close();
});
test('unconfirmed and partial refund do not remove access; local pay callback is disabled', async () => {
  const { app, setPayment } = setup(':memory:'); const { order, invoice } = await prepare(app);
  await app.handle(10, 'pay-parent:' + order.id); assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
  setPayment(snapshot(invoice)); await app.payments.notify(notice(invoice));
  setPayment(snapshot(invoice, 'partially_refunded', '1.00')); await assert.rejects(app.payments.notify(notice(invoice)));
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid'); app.close();
});

test('checking a paid invoice offers the same course, family and optional schedule choices', async () => {
  for (const notifyFirst of [false, true]) {
    const { app, setPayment } = setup(':memory:');
    const { order, invoice } = await prepare(app);
    setPayment(snapshot(invoice));
    if (notifyFirst) await app.payments.notify(notice(invoice));
    if (!notifyFirst) await app.payments.refresh(10, order.id);
    const result = await app.handle(10, 'provider-parent:' + order.id);
    const buttons = result.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some(b => b.callback_data === 'family-choose:shared'));
    assert.ok(!buttons.some(b => b.callback_data === 'training'));
    assert.ok(buttons.some(b => b.callback_data === 'family-choose:invite'));
    assert.equal(app.store.one('SELECT count(*) n FROM payments').n, 1);
    app.close();
  }
});

test('uncertain invoice issuance recovers by reference without a second creation', async () => {
  const { app, client } = setup(':memory:'); let issued, creates = 0;
  client.createInvoice = async value => { issued = value; creates++; throw Object.assign(new Error('lost response'), { status: 503 }); };
  // The real client reports failed requests as AppError.
  const { AppError } = await import('../src/store.mjs');
  client.createInvoice = async value => { issued = value; creates++; throw new AppError(503, 'unavailable'); };
  client.findInvoices = async () => [{ id: '88', orderid: issued.ref, clientid: issued.client, pay_amount: (issued.amount / 100).toFixed(2) }];
  await app.handle(20, 'start'); await app.handle(20, 'checkout'); const order = app.store.pendingOrder(20);
  await app.handle(20, 'buy-role:' + order.id + ':parent');
  const first = await app.handle(20, 'provider-parent:' + order.id); assert.match(first.text, /проверяется/);
  await app.payments.reconcile();
  app.store.run('UPDATE learning_provider_invoices SET issue_due_at=0 WHERE order_id=?', order.id);
  await app.payments.reconcile();
  const second = await app.handle(20, 'provider-parent:' + order.id); assert.equal(second.reply_markup.inline_keyboard[0][0].url, 'https://sandbox.example/bill/88');
  assert.equal(creates, 1); app.close();
});
test('signed conflicting amount is retained; unsafe links and cross-owner use are rejected', async () => {
  const { app, client } = setup(':memory:'); const { order, invoice } = await prepare(app);
  await assert.rejects(app.payments.notify(notice(invoice, '55', '1.00')));
  assert.equal(app.store.one("SELECT count(*) n FROM learning_provider_checks WHERE outcome='notice_mismatch'").n, 1);
  await assert.rejects(app.payments.issue(99, order.id, 'parent'));
  client.createInvoice = async () => ({ id: '99', url: 'https://evil.example/bill/99' });
  await app.handle(22, 'start'); await app.handle(22, 'checkout'); const other = app.store.pendingOrder(22);
  await app.handle(22, 'buy-role:' + other.id + ':parent'); const result = await app.handle(22, 'provider-parent:' + other.id);
  assert.ok(!result.reply_markup.inline_keyboard.flat().some(item => item.url)); app.close();
});

test('provider payment rolls back when access notification cannot be queued', async () => {
  const { app, setPayment } = setup(':memory:');
  try {
    const { order, invoice } = await prepare(app); setPayment(snapshot(invoice));
    app.store.db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON outbox WHEN NEW.kind='payment' BEGIN SELECT RAISE(ABORT,'queue failed'); END");
    await assert.rejects(app.payments.notify(notice(invoice)));
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,0);
    app.store.db.exec('DROP TRIGGER reject_notice');
    await app.payments.notify(notice(invoice)); await app.payments.notify(notice(invoice));
    assert.equal(app.store.one('SELECT count(*) n FROM outbox WHERE key=?','payment-open:'+order.id).n,1);
  } finally {app.close();}
});

test('worker confirms payment and sends access without a click; cooldown survives restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'learning-poll-')); const path = join(dir, 'db');
  let clock = 1000000; let { app, client, setInvoice, setPayment } = setup(path, () => clock);
  const { order, invoice, result } = await prepare(app);
  assert.equal(result.reply_markup.inline_keyboard[0][0].text, '💳 Перейти к оплате');
  assert.match(result.text, /доступ к курсу откроется автоматически/);
  clock += 60_000;
  let calls = 0; const original = client.invoice; client.invoice = async (...args) => { calls++; return original(...args); };
  setPayment(snapshot(invoice, 'created')); await app.payments.reconcile();
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'pending');
  await app.payments.reconcile(); assert.equal(calls, 1);
  app.close(); ({ app, client, setInvoice, setPayment } = setup(path, () => clock)); setInvoice(invoice); setPayment(snapshot(invoice));
  calls = 0; const afterRestart = client.invoice; client.invoice = async (...args) => { calls++; return afterRestart(...args); };
  await app.payments.reconcile(); assert.equal(calls, 0); clock += 60_000;
  let sent; const delivered = new Promise(resolve => { sent = resolve; });
  const stop = app.startWorker(async (method, body) => { if (/✅ Оплата прошла успешно!/.test(body.text)) sent({ method, body }); return { message_id: 1 }; });
  const message = await delivered; await stop();
  assert.equal(message.method, 'sendMessage'); assert.equal(message.body.chat_id, 10); assert.match(message.body.text, /✅ Оплата прошла успешно!/);
  await app.payments.reconcile(); await app.payments.notify(notice(invoice));
  assert.equal(app.store.one('SELECT count(*) n FROM payments').n, 1);
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment'").n, 1);
  app.close(); rmSync(dir, { recursive: true, force: true });
});

test('invoice notice offers immediate checking and uses the original amount', async () => {
  let now = 1000000, creates = 0;
  const { app, client } = setup(':memory:', () => now);
  const createInvoice = client.createInvoice;
  client.createInvoice = async value => { creates++; return createInvoice(value); };
  try {
    const { order, invoice } = await prepare(app);
    const deliveries = [];
    await app.outbox.tick(async (_, body) => { deliveries.push(body); return { message_id: 1 }; }, app.prepareNotice);
    const buttons = deliveries[0].reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some(b => b.text === '💳 Перейти к оплате' && b.url === invoice.url));
    assert.deepEqual(buttons.map(b=>b.text), ['💳 Перейти к оплате','🔍 Проверить оплату','🔙 Назад']);
    assert.match(deliveries[0].text,/3\s999 ₽[\s\S]*отключите VPN/);
    const status = buttons[1];
    assert.equal(status.callback_data, 'provider-parent:' + order.id);
    const early = await app.handle(10, status.callback_data);
    assert.ok(early.reply_markup.inline_keyboard.flat().some(b => b.text === '🔍 Проверить оплату'));
    now += 90_000;
    const delayed = await app.handle(10, status.callback_data);
    assert.ok(delayed.reply_markup.inline_keyboard.flat().some(b => b.text === '🔍 Проверить оплату'));
    await app.payments.reconcile();
    assert.equal(creates, 1);
    assert.equal(app.store.one('SELECT count(*) n FROM learning_provider_invoices WHERE order_id=?', order.id).n, 1);
  } finally { app.close(); }
});

test('poll checks cancelled invoices, skips changed roles and continues after provider errors', async () => {
  const { app, client, setPayment } = setup(':memory:');
  try {
    const a = await prepare(app, 10); app.store.checkout(10, { cancel: a.order.id });
    const b = await prepare(app, 11); app.store.selectBuyerRole(11, b.order.id, 'athlete');
    const c = await prepare(app, 12); const d = await prepare(app, 13);
    const queried = [];
    client.invoice = async id => {
      const invoice = app.store.one('SELECT * FROM learning_provider_invoices WHERE invoice=?', id); queried.push(invoice.order_id);
      if (invoice.order_id === c.order.id) throw new Error('offline');
      return { id, orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), paymentid: '55' };
    };
    app.store.run('UPDATE learning_provider_invoices SET next_check_at=0');
    setPayment(snapshot(d.invoice, 'partially_refunded', '1.00')); await app.payments.reconcile();
    assert.deepEqual(new Set(queried), new Set([a.order.id, c.order.id, d.order.id]));
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
    assert.equal(app.store.one("SELECT count(*) n FROM learning_provider_checks WHERE outcome='partial_refund_review'").n, 1);
  } finally { app.close(); }
});

test('poll-only configuration rejects unsigned webhook notices', async () => {
  const client = { }; const app = createLearningApplication(':memory:', { secret: 'local', botId: 1,
    payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', client } });
  try { await assert.rejects(app.payments.notify(new URLSearchParams()), { status: 403 }); } finally { app.close(); }
});

test('payment screen persists a request without waiting for a stalled provider', async () => {
  const { app, client } = setup(':memory:');
  let started = 0;
  client.createInvoice = async () => { started++; return new Promise(() => {}); };
  try {
    await app.handle(60, 'start'); await app.handle(60, 'checkout');
    const order = app.store.pendingOrder(60);
    await app.handle(60, 'buy-role:' + order.id + ':parent');
    const result = await Promise.race([Promise.resolve(app.handle(60, 'provider-parent:' + order.id)), new Promise(resolve => setTimeout(() => resolve(null), 40))]);
    assert.ok(result, 'screen must not wait for provider');
    assert.match(result.text, /проверяется|готовится/i);
    assert.equal(started, 0);
    assert.ok(app.store.one('SELECT ref FROM learning_provider_invoices WHERE order_id=?', order.id));
  } finally { app.close(); }
});

test('reserved invoice survives restart and worker sends link without repeating ambiguous POST', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payment-queue-')); const path = join(dir, 'db');
  let now = 1000000, calls = 0, sent;
  let instance = setup(path, () => now);
  try {
    instance.client.createInvoice = async v => { calls++; sent = v; throw new Error('ambiguous'); };
    await instance.app.handle(71, 'start'); await instance.app.handle(71, 'checkout');
    const order = instance.app.store.pendingOrder(71); await instance.app.handle(71, 'buy-role:' + order.id + ':parent');
    await instance.app.handle(71, 'provider-parent:' + order.id, undefined, { updateId: 701 });
    await instance.app.payments.reconcile(); assert.equal(calls, 1);
    instance.app.close(); instance = setup(path, () => now);
    instance.client.createInvoice = async () => { calls++; throw Error('duplicate'); };
    instance.client.findInvoices = async () => [{ id: '88', orderid: sent.ref, clientid: sent.client, pay_amount: (sent.amount / 100).toFixed(2) }];
    now += 60_001;
    await instance.app.payments.reconcile();
    const row = instance.app.store.one('SELECT * FROM learning_provider_invoices WHERE order_id=?', order.id);
    assert.equal(row.invoice, '88'); assert.equal(calls, 1);
    const deliveries = [];
    await instance.app.outbox.tick(async (_, body) => { deliveries.push(body); return { message_id: 1 }; }, instance.app.prepareNotice);
    assert.equal(deliveries.length, 1); assert.equal(deliveries[0].chat_id, 71); assert.equal(deliveries[0].reply_markup.inline_keyboard[0][0].url, 'https://sandbox.example/bill/88');
  } finally { instance.app.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('opt-in fiscal checkout accepts one contact and deletes it after invoice request', async () => {
  let received;
  const client = { createInvoice: async invoice => { received = invoice; return { id: '90', url: 'https://sandbox.example/bill/90' }; }, invoice: async () => ({}), findInvoices: async () => [] };
  const app = createLearningApplication(':memory:', { secret: 'local', botId: 1, now: () => 1000000, payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', client, fiscalProfile: 'service_full_no_vat' } });
  try {
    await app.handle(80, 'start'); await app.handle(80, 'checkout'); const order = app.store.pendingOrder(80);
    await app.handle(80, 'buy-role:' + order.id + ':parent');
    const prompt = await app.handle(80, 'provider-parent:' + order.id); assert.match(prompt.text, /почт|телефон/i);
    assert.match((await app.handle(80, 'input', 'bad')).text, /почт|телефон/i);
    const pending = await app.handle(80, 'input', 'person@example.test'); assert.match(pending.text, /готовится|проверяется/i);
    await app.payments.reconcile(); assert.equal(received.email, 'person@example.test');
    assert.equal(app.store.one('SELECT count(*) n FROM learning_provider_contacts').n, 0);
  } finally { app.close(); }
});

test('payment opens access while receipt is pending and queues verified receipt separately', async () => {
  let value, ready = false, now = 1000000;
  const client = { createInvoice: async invoice => { value = invoice; return { id: '90', url: 'https://sandbox.example/bill/90' }; }, invoice: async () => ({ id: '90', orderid: value.ref, clientid: value.client, pay_amount: (value.amount / 100).toFixed(2), paymentid: '55' }), payment: async () => ({ id: '55', orderid: value.ref, clientid: value.client, pay_amount: (value.amount / 100).toFixed(2), status: 'success', refund_amount: '0.00' }), receipt: async () => ready ? 'https://sandbox.example/receipt/Safe_1/?rc_id=77' : undefined };
  const app = createLearningApplication(':memory:', { secret: 'local', botId: 1, now: () => now, payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', client, fiscalProfile: 'service_full_no_vat' } });
  try {
    await app.handle(81, 'start'); await app.handle(81, 'checkout'); const order = app.store.pendingOrder(81);
    await app.handle(81, 'buy-role:' + order.id + ':parent'); await app.handle(81, 'provider-parent:' + order.id); await app.handle(81, 'input', 'x@example.test');
    await app.payments.reconcile(); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment-receipt'").n, 0);
    app.store.run('UPDATE learning_provider_invoices SET receipt_attempts=20 WHERE order_id=?', order.id);
    now += 60_001; await app.payments.reconcile();
    assert.equal(app.store.one('SELECT receipt_next_at FROM learning_provider_invoices WHERE order_id=?', order.id).receipt_next_at, now + 15 * 60_000);
    now += 15 * 60_000; ready = true; await app.payments.reconcile();
    assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment-receipt'").n, 1);
    const output = []; await app.outbox.tick(async (_, body) => { output.push(body); return { message_id: 1 }; }, app.prepareNotice);
    assert.ok(output.some(x => x.reply_markup?.inline_keyboard?.flat().some(b => b.url === 'https://sandbox.example/receipt/Safe_1/?rc_id=77')));
  } finally { app.close(); }
});

test('intent insertion failure rolls back update dedupe so the same update can retry', async () => {
  const { app } = setup(':memory:');
  try {
    await app.handle(91, 'start'); await app.handle(91, 'checkout'); const order = app.store.pendingOrder(91); await app.handle(91, 'buy-role:' + order.id + ':parent');
    app.store.db.exec("CREATE TRIGGER reject_intent BEFORE INSERT ON learning_provider_invoices BEGIN SELECT RAISE(ABORT,'queue unavailable'); END");
    assert.throws(() => app.handle(91, 'provider-parent:' + order.id, undefined, { updateId: 920 }));
    assert.equal(app.store.one('SELECT count(*) n FROM learning_updates WHERE update_id=920').n, 0);
    app.store.db.exec('DROP TRIGGER reject_intent');
    assert.match(app.handle(91, 'provider-parent:' + order.id, undefined, { updateId: 920 }).text, /готовится/);
    assert.equal(app.store.one('SELECT count(*) n FROM learning_provider_invoices WHERE order_id=?', order.id).n, 1);
  } finally { app.close(); }
});

test('concurrent callback and poll confirm exactly one enrollment and access notice', async () => {
  const { app, setPayment } = setup(':memory:');
  try {
    const { order, invoice } = await prepare(app, 92); setPayment(snapshot(invoice));
    app.store.run('UPDATE learning_provider_invoices SET next_check_at=0 WHERE order_id=?', order.id);
    await Promise.all([app.payments.reconcile(), app.payments.notify(notice(invoice)), app.payments.notify(notice(invoice))]);
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments WHERE order_id=?', order.id).n, 1);
    assert.equal(app.store.one('SELECT count(*) n FROM payments WHERE order_id=?', order.id).n, 1);
    assert.equal(app.store.one('SELECT count(*) n FROM outbox WHERE key=?', 'payment-open:' + order.id).n, 1);
  } finally { app.close(); }
});

test('paid reconciliation detects full refund without a manual refresh', async () => {
  const { app, setPayment } = setup(':memory:');
  try {
    const { order, invoice } = await prepare(app, 101); setPayment(snapshot(invoice)); await app.payments.notify(notice(invoice));
    setPayment(snapshot(invoice, 'refunded', (invoice.amount / 100).toFixed(2)));
    await app.payments.reconcile();
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'refunded');
    assert.equal(app.family.access(101), undefined);
  } finally { app.close(); }
});

test('course access checks paid refund first but preserves access on provider errors', async () => {
  const { app, client, setPayment } = setup(':memory:');
  try {
    const { order, invoice } = await prepare(app, 102); setPayment(snapshot(invoice)); await app.payments.notify(notice(invoice));
    const original = client.invoice; client.invoice = async () => { throw Error('offline'); };
    await app.handle(102, 'course'); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid'); assert.ok(app.family.access(102));
    client.invoice = original; setPayment(snapshot(invoice, 'refunded', (invoice.amount / 100).toFixed(2)));
    await app.handle(102, 'course');
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'refunded'); assert.equal(app.family.access(102), undefined);
  } finally { app.close(); }
});

test('changed buyer role suppresses old invoice link and blocks a conflicting fresh order', async () => {
  const { app } = setup(':memory:');
  try {
    const { order, invoice } = await prepare(app, 103); assert.ok(invoice.url);
    await app.handle(103, 'buy-role:' + order.id + ':athlete');
    const screen = await app.handle(103, 'provider-athlete:' + order.id);
    assert.ok(!screen.reply_markup.inline_keyboard.flat().some(b => b.url === invoice.url));
    const sends = []; await app.outbox.tick(async (_, body) => { sends.push(body); return { message_id: 1 }; }, app.prepareNotice);
    assert.ok(!sends.some(body => body.reply_markup?.inline_keyboard?.flat().some(b => b.url === invoice.url)));
    app.store.checkout(103, { cancel: order.id });
    assert.throws(() => app.store.checkout(103, { buyerRole: 'athlete' }), { code: 'provider_unresolved' });

  } finally { app.close(); }
});

test('paid reconciliation is bounded, fair across batches and retains its cooldown after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paid-reconcile-')); const path = join(dir, 'db');
  let instance = setup(path); const calls = [];
  try {
    for (const id of [111, 112, 113]) {
      const { invoice } = await prepare(instance.app, id); const payment = { ...snapshot(invoice), id: String(1000 + id) }; instance.setPayment(payment); await instance.app.payments.notify(notice(invoice, payment.id));
    }
    instance.app.store.run('UPDATE learning_provider_invoices SET next_paid_check_at=0');
    instance.client.invoice = async id => { calls.push(id); return {}; };
    await instance.app.payments.reconcile(); assert.equal(calls.length, 2);
    await instance.app.payments.reconcile(); assert.equal(calls.length, 3);
    instance.app.close(); instance = setup(path); instance.client.invoice = async id => { calls.push(id); return {}; };
    await instance.app.payments.reconcile(); assert.equal(calls.length, 3);
  } finally { instance.app.close(); rmSync(dir, { recursive: true, force: true }); }
});


test('confirmed timely payment recovers an expired issued invoice exactly once', async () => {
  let clock = 1_000_000; const { app, client, setPayment } = setup(':memory:', () => clock);
  try {
    const { order, invoice } = await prepare(app, 110);
    client.timelyPayment = payment => payment.obtain_datetime === 'valid';
    client.invoice = async () => ({ id: invoice.invoice, orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), status: 'paid', paymentid: '55' });
    setPayment({ ...snapshot(invoice), obtain_datetime: 'valid' });
    clock = order.expires_at + 1; app.store.expire();
    assert.throws(() => app.store.checkout(110), { code: 'provider_unresolved' });
    await app.payments.reconcile(); await app.payments.refresh(110, order.id);
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 1);
    assert.equal(app.store.one('SELECT count(*) n FROM payments').n, 1);
  } finally { app.close(); }
});

test('late invoice requires exact provider invoice and timely capture, and refuses mismatches', async () => {
  let clock = 1_000_000; const { app, client, setPayment } = setup(':memory:', () => clock);
  try {
    const { order, invoice } = await prepare(app, 111);
    client.timelyPayment = p => p.obtain_datetime === 'valid';
    let status = 'paid', id = invoice.invoice;
    client.invoice = async () => ({ id, orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), status, paymentid: '55' });
    clock = order.expires_at + 1; app.store.expire();
    setPayment({ ...snapshot(invoice), obtain_datetime: 'late' }); await app.payments.reconcile();
    setPayment({ ...snapshot(invoice), obtain_datetime: 'valid' }); status = 'sent'; await app.payments.refresh(111, order.id);
    status = 'paid'; id = '999'; await app.payments.refresh(111, order.id);
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
  } finally { app.close(); }
});


test('provider-confirmed expired unpaid invoice permits a fresh order for expired and cancelled local orders', async () => {
  for (const cancelled of [false, true]) {
    let clock = 1_000_000; const { app, client } = setup(':memory:', () => clock);
    try {
      const { order, invoice } = await prepare(app, 120);
      if (cancelled) app.store.checkout(120, { cancel: order.id });
      clock = invoice.expires_at + 1; app.store.expire();
      client.invoice = async () => ({ id: invoice.invoice, orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), status: 'expired', paymentid: null });
      await app.payments.reconcile();
      assert.equal(app.store.one('SELECT resolution FROM learning_provider_invoices WHERE ref=?', invoice.ref).resolution, 'closed_unpaid');
      const next = app.store.checkout(120, { buyerRole: 'parent' });
      assert.notEqual(next.id, order.id);
      app.payments.reserve(120, next.id, 'parent');
      assert.equal(app.store.one('SELECT count(*) n FROM learning_provider_invoices').n, 2);
      await app.payments.reconcile();
      assert.equal(app.store.one('SELECT invoice FROM learning_provider_invoices WHERE order_id=?', next.id).invoice, '43');
    } finally { app.close(); }
  }
});

test('ambiguous issuance after expiry is found only by lookup and adopts the exact paid invoice', async () => {
  let clock = 1_000_000, creates = 0, searches = 0, issued;
  const { app, client, setPayment } = setup(':memory:', () => clock);
  try {
    client.createInvoice = async value => { issued = value; creates++; throw new Error('lost response'); };
    await app.handle(121, 'start'); await app.handle(121, 'checkout'); const order = app.store.pendingOrder(121);
    await app.handle(121, 'buy-role:' + order.id + ':parent'); await app.handle(121, 'provider-parent:' + order.id); await app.payments.reconcile();
    const invoice = app.store.one('SELECT * FROM learning_provider_invoices WHERE order_id=?', order.id);
    assert.equal(creates, 1); assert.equal(invoice.invoice, null);
    client.findInvoices = async () => { searches++; return [{ id: '88', orderid: issued.ref, clientid: issued.client, pay_amount: (issued.amount / 100).toFixed(2) }]; };
    client.invoice = async () => ({ id: '88', orderid: issued.ref, clientid: issued.client, pay_amount: (issued.amount / 100).toFixed(2), status: 'paid', paymentid: '55' });
    client.timelyPayment = () => true; setPayment(snapshot(invoice));
    clock = order.expires_at + 1; app.store.expire(); await app.payments.reconcile();
    assert.equal(searches, 1); assert.equal(creates, 1);
    assert.equal(app.store.one('SELECT invoice FROM learning_provider_invoices WHERE ref=?', invoice.ref).invoice, '88');
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
  } finally { app.close(); }
});

test('ambiguous cancelled issuance has durable bounded retries and requires review', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payment-resolution-')); const path = join(dir, 'db');
  let clock = 1_000_000, searches = 0, creates = 0;
  let { app, client } = setup(path, () => clock);
  try {
    client.createInvoice = async () => { creates++; throw new Error('lost response'); };
    await app.handle(122, 'start'); await app.handle(122, 'checkout'); const order = app.store.pendingOrder(122);
    await app.handle(122, 'buy-role:' + order.id + ':parent'); await app.handle(122, 'provider-parent:' + order.id); await app.payments.reconcile();
    app.store.checkout(122, { cancel: order.id });
    client.findInvoices = async () => { searches++; return []; };
    await app.payments.reconcile(); assert.equal(searches, 1);
    app.close(); ({ app, client } = setup(path, () => clock)); client.findInvoices = async () => { searches++; return []; };
    await app.payments.reconcile(); assert.equal(searches, 1);
    for (let i = 0; i < 11; i++) { clock += 16 * 60_000; await app.payments.reconcile(); }
    assert.equal(app.store.one('SELECT resolution FROM learning_provider_invoices WHERE order_id=?', order.id).resolution, 'review');
    clock += 60 * 60_000; await app.payments.reconcile();
    assert.equal(searches, 12); assert.equal(creates, 1);
    assert.throws(() => app.store.checkout(122), { code: 'provider_unresolved' });
  } finally { app.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('existing payment schema upgrades in place and retains the previous paid order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payment-old-schema-')); const path = join(dir, 'db');
  let { app, setPayment } = setup(path);
  try {
    const { order, invoice } = await prepare(app, 123); setPayment(snapshot(invoice)); await app.payments.refresh(123, order.id);
    app.store.db.exec("DELETE FROM learning_migrations WHERE name='paykeeper-resolution-1'; ALTER TABLE learning_provider_invoices DROP COLUMN resolution_started_at; ALTER TABLE learning_provider_invoices DROP COLUMN resolution_attempts; ALTER TABLE learning_provider_invoices DROP COLUMN resolution;");
    app.close(); ({ app } = setup(path));
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    assert.equal(app.store.one('SELECT payment_id FROM learning_provider_invoices WHERE order_id=?', order.id).payment_id, '55');
    assert.equal(app.store.one('SELECT resolution FROM learning_provider_invoices WHERE order_id=?', order.id).resolution, 'unresolved');
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 1);
  } finally { app.close(); rmSync(dir, { recursive: true, force: true }); }
});


test('terminal invoice is not cleared on contradictory or mismatched provider evidence', async () => {
  let clock = 1_000_000; const { app, client } = setup(':memory:', () => clock);
  try {
    const { order, invoice } = await prepare(app, 124); clock = order.expires_at + 1; app.store.expire();
    const snapshot = { id: invoice.invoice, orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), status: 'expired', paymentid: null };
    for (const change of [{ paymentid: '55' }, { paid_datetime: '2026-01-01 01:00:00' }, { clientid: 'other' }, { id: '999' }, { paymentid: undefined }]) {
      client.invoice = async () => ({ ...snapshot, ...change });
      try { await app.payments.refresh(124, order.id); } catch {}
      assert.equal(app.store.one('SELECT resolution FROM learning_provider_invoices WHERE ref=?', invoice.ref).resolution, 'unresolved');
      assert.throws(() => app.store.checkout(124), { code: 'provider_unresolved' });
    }
  } finally { app.close(); }
});

test('sent invoice notice works through Telegram stale-message guard only for its owner and exact callback', async () => {
  const { telegramDialog } = await import('../src/telegram.mjs');
  let now=1000000,creates=0;const {app,client,setPayment}=setup(':memory:',()=>now);
  const create=client.createInvoice;client.createInvoice=async v=>{creates++;return create(v);};
  const calls=[],navigation=new Map([[10,100]]);let nextMessage=300;
  const call=async(method,body)=>{calls.push({method,body});return method==='sendMessage'?{message_id:nextMessage++}:true;};
  const handle=telegramDialog(call,'synthetic_bot',new Blob(),navigation,{courseFlow:app.handle,learning:true,release:true,isInvoiceNotice:app.isInvoiceNotice});
  const press=async(id,messageId,data,chatId=id)=>handle({callback_query:{id:'query',from:{id},data,message:{message_id:messageId,chat:{id:chatId,type:'private'},has_protected_content:true}}});
  try {
    const {order,invoice}=await prepare(app);
    await app.outbox.tick(async()=>({message_id:200}),app.prepareNotice);
    assert.equal(app.store.one("SELECT message_id FROM outbox WHERE kind='payment-invoice'").message_id,200);
    const action='provider-parent:'+order.id;
    for (const [id,msg,data] of [[10,201,action],[11,200,action],[10,200,'provider-athlete:'+order.id],[10,200,'void:'+order.id],[10,200,action+':extra'],[10,200,'provider-parent:00000000-0000-0000-0000-000000000000']]) {
      calls.length=0;await press(id,msg,data);assert.ok(!calls.some(x=>x.method==='sendMessage'));assert.match(calls.at(-1).body.text,/актуальное меню/);
    }
    calls.length=0;await press(11,200,action,10);assert.equal(calls.length,0);
    calls.length=0;await press(10,200,action);
    let screen=calls.find(x=>x.method==='sendMessage').body;
    assert.ok(screen.reply_markup.inline_keyboard.flat().some(b=>b.url===invoice.url));
    assert.ok(screen.reply_markup.inline_keyboard.flat().some(b=>b.text==='🔍 Проверить оплату'));
    assert.equal(navigation.get(10),300);assert.equal(creates,1);
    app.store.run('UPDATE learning_provider_invoices SET issue_error=1 WHERE order_id=?',order.id);
    calls.length=0;await press(10,200,action);screen=calls.find(x=>x.method==='sendMessage').body;
    assert.ok(screen.reply_markup.inline_keyboard.flat().some(b=>b.text==='🔍 Проверить оплату'));
    app.store.run('UPDATE learning_provider_invoices SET issue_error=0 WHERE order_id=?',order.id);
    now+=90_000;calls.length=0;await press(10,200,action);
    screen=calls.find(x=>x.method==='sendMessage').body;
    assert.ok(screen.reply_markup.inline_keyboard.flat().some(b=>b.text==='🔍 Проверить оплату'));
    setPayment(snapshot(invoice));await app.payments.refresh(10,order.id);
    calls.length=0;await press(10,200,action);screen=calls.find(x=>x.method==='sendMessage').body;
    assert.ok(screen.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='course'));
    assert.equal(creates,1);assert.equal(app.store.one('SELECT count(*) n FROM payments').n,1);
  } finally {app.close();}
});

test('cancelled or expired invoice notice never creates or reissues a payment', async () => {
  const { telegramDialog } = await import('../src/telegram.mjs');
  for(const disposition of ['cancelled','expired']){
    let now=1000000,creates=0;const {app,client}=setup(':memory:',()=>now);const create=client.createInvoice;client.createInvoice=async v=>{creates++;return create(v);};
    const calls=[],nav=new Map([[10,100]]),call=async(method,body)=>{calls.push({method,body});return method==='sendMessage'?{message_id:300}:true;};
    const handle=telegramDialog(call,'synthetic_bot',new Blob(),nav,{courseFlow:app.handle,learning:true,release:true,isInvoiceNotice:app.isInvoiceNotice});
    try {
      const {order}=await prepare(app);await app.outbox.tick(async()=>({message_id:200}),app.prepareNotice);
      if(disposition==='cancelled')app.store.checkout(10,{cancel:order.id});else now=order.expires_at+1;
      await handle({callback_query:{id:'q',from:{id:10},data:'provider-parent:'+order.id,message:{message_id:200,chat:{id:10,type:'private'}}}});
      const sent=calls.find(x=>x.method==='sendMessage');assert.ok(sent);assert.ok(!sent.body.reply_markup.inline_keyboard.flat().some(b=>b.url));
      assert.equal(creates,1);assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,0);
    } finally {app.close();}
  }
});

test('provider confirmation schedules setup once on first payment and never backfills on replay', async () => {
  const {app,setPayment}=setup(':memory:');
  try {
    const {order,invoice}=await prepare(app);setPayment(snapshot(invoice));
    await app.payments.notify(notice(invoice));
    const task=app.store.one("SELECT * FROM outbox WHERE kind='training-setup'");assert.ok(task);
    assert.equal(task.due_at,app.store.one('SELECT paid_at FROM orders WHERE id=?',order.id).paid_at+7*86400000);
    await app.payments.notify(notice(invoice));assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='training-setup'").n,1);
    app.store.run("DELETE FROM outbox WHERE kind='training-setup'");await app.payments.notify(notice(invoice));
    assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='training-setup'").n,0);
  } finally {app.close();}
});

test('invoice checks acknowledge first and target only the owner with throttling and shared in-flight work', async () => {
  const {telegramDialog}=await import('../src/telegram.mjs'); let now=1_000_000; const {app,client}=setup(':memory:',()=>now);
  try {
    const {order}=await prepare(app); await app.outbox.tick(async()=>({message_id:200}),app.prepareNotice);
    let release, gets=0; client.invoice=()=>{gets++;return new Promise(resolve=>{release=resolve;});};
    const calls=[], nav=new Map([[10,100]]), call=async(method,body)=>{calls.push({method,body});return method==='sendMessage'?{message_id:300}:true;};
    const handle=telegramDialog(call,'synthetic_bot',new Blob(),nav,{courseFlow:app.handle,learning:true,release:true,isInvoiceNotice:app.isInvoiceNotice,isPaymentCheck:app.isPaymentCheck,checkPayment:app.checkPayment});
    const action='provider-parent:'+order.id,press=(messageId)=>handle({callback_query:{id:'q',from:{id:10},data:action,message:{message_id:messageId,chat:{id:10,type:'private'}}}});
    const pending = press(200);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls.map(c=>c.method),['answerCallbackQuery','editMessageText']);
    assert.equal(calls[1].body.message_id,200);
    assert.match(calls[1].body.text,/^⏳ Проверяем оплату/);
    assert.deepEqual(calls[1].body.reply_markup.inline_keyboard,[]);
    assert.equal(gets,1);
    assert.equal(app.store.one('SELECT next_check_at FROM learning_provider_invoices WHERE order_id=?',order.id).next_check_at,now+15_000);
    await press(200);assert.equal(gets,1);
    assert.equal(app.payments.requestCheck(11,order.id,'parent'),undefined);assert.equal(app.payments.requestCheck(10,order.id,'athlete'),undefined);
    release({});await pending;
    assert.match(calls.at(-1).body.text,/^⚠️ Не удалось проверить оплату/);
    assert.deepEqual(calls.at(-1).body.reply_markup.inline_keyboard.flat().map(b=>b.callback_data),[action,'help']);
    await press(200);assert.equal(gets,1);
  } finally {app.close();}
});

test('fresh pending checks are rescheduled in 15 seconds and old ones retain 60 seconds',async()=>{
  let now=1_000_000;const {app}=setup(':memory:',()=>now);try{
    const {order}=await prepare(app);app.store.run('UPDATE learning_provider_invoices SET next_check_at=0 WHERE order_id=?',order.id);
    await app.payments.reconcile();assert.equal(app.store.one('SELECT next_check_at FROM learning_provider_invoices WHERE order_id=?',order.id).next_check_at,now+15_000);
    now+=9*60_000;await app.payments.reconcile();
    assert.equal(app.store.one('SELECT next_check_at FROM learning_provider_invoices WHERE order_id=?',order.id).next_check_at,now+15_000);
    now+=60_000;await app.payments.reconcile();
    assert.equal(app.store.one('SELECT next_check_at FROM learning_provider_invoices WHERE order_id=?',order.id).next_check_at,now+60_000);
  }finally{app.close();}
});

test('unrelated Telegram updates do not send a menu or consume an active form',async()=>{
  const {telegramDialog}=await import('../src/telegram.mjs');const {app}=setup(':memory:');const calls=[];
  const call=async(method,body)=>{calls.push({method,body});return {message_id:123};};
  const handle=telegramDialog(call,'synthetic_bot',new Blob(),new Map(),{courseFlow:app.handle,learning:true,release:true});
  const msg=(from,text,extra={})=>({message:{chat:{id:10,type:'private'},from,...(text===undefined?{}:{text}),...extra}});
  try{
    await handle(msg({id:10},'/start'));calls.length=0;
    await handle(msg({id:11},'чужой текст'));await handle(msg({id:10,is_bot:true},'эхо'));await handle(msg(undefined,'текст'));await handle(msg({id:10},undefined,{photo:[]}));
    assert.equal(calls.length,0); assert.equal(app.store.one('SELECT kind FROM learning_forms WHERE account_id=10').kind,'onboarding-name');
    await handle(msg({id:10},'/skip'));assert.ok(calls.some(x=>x.method==='sendMessage')); calls.length=0;
    await handle(msg({id:10},'первый'));await handle(msg({id:10},'второй'));assert.equal(calls.length,0);
  }finally{app.close();}
});

test('pending, network error and confirmed payment edit the same invoice without sending duplicate access',async t=>{
  const {telegramDialog}=await import('../src/telegram.mjs');
  let now=1000000;
  const {app,client,setPayment}=setup(':memory:',()=>now); t.after(()=>app.close());
  const {order,invoice}=await prepare(app);
  await app.outbox.tick(async()=>({message_id:200}),app.prepareNotice);
  const calls=[],call=async(method,body)=>{calls.push({method,body});return {message_id:200};};
  const handle=telegramDialog(call,'synthetic_bot',new Blob(),new Map(),{courseFlow:app.handle,learning:true,release:true,isInvoiceNotice:app.isInvoiceNotice,isPaymentCheck:app.isPaymentCheck,checkPayment:app.checkPayment});
  const press=()=>handle({callback_query:{id:'query',from:{id:10},data:'provider-parent:'+order.id,message:{message_id:200,chat:{id:10,type:'private'}}}});
  await press();
  assert.match(calls.at(-1).body.text,/^🕐 Ожидаем подтверждения оплаты/);
  assert.equal(calls.at(-1).body.reply_markup.inline_keyboard[1][0].url,invoice.url);
  const get=client.invoice;client.invoice=async()=>{throw new Error('offline');};
  now+=15000;await press();assert.match(calls.at(-1).body.text,/^⚠️ Не удалось проверить оплату/);
  client.invoice=get;setPayment(snapshot(invoice));now+=15000;await press();
  assert.match(calls.at(-1).body.text,/^✅ Оплата прошла успешно![\s\S]*«Смелее к старту»/);
  assert.deepEqual(calls.at(-1).body.reply_markup.inline_keyboard.flat().map(b=>b.callback_data),['course','course-tips']);
  await app.payments.notify(notice(invoice));await app.outbox.tick(call,app.prepareNotice);
  assert.ok(calls.every(c=>c.method==='answerCallbackQuery'||(c.method==='editMessageText'&&c.body.message_id===200)));
  assert.equal(calls.filter(c=>c.body.text?.startsWith('✅')).length,1);
  assert.equal(app.store.one("SELECT status FROM outbox WHERE kind='payment'").status,'sent');
});

test('automatic confirmation removes the invoice keyboard and keeps one access notice',async t=>{
  const {app,setPayment}=setup(':memory:');t.after(()=>app.close());
  const {invoice}=await prepare(app);
  await app.outbox.tick(async()=>({message_id:201}),app.prepareNotice);
  setPayment(snapshot(invoice));await app.payments.notify(notice(invoice));
  const calls=[];
  await app.outbox.tick(async(method,body)=>{calls.push({method,body});return {message_id:202};},app.prepareNotice);
  assert.deepEqual(calls.map(c=>c.method),['sendMessage','editMessageReplyMarkup']);
  assert.equal(calls[1].body.message_id,201);
  assert.deepEqual(calls[1].body.reply_markup.inline_keyboard,[]);
});

test('checking from the active menu retires the other invoice message after confirmation',async t=>{
  const {app,setPayment}=setup(':memory:');t.after(()=>app.close());
  const {invoice,order}=await prepare(app);
  await app.outbox.tick(async()=>({message_id:201}),app.prepareNotice);
  setPayment(snapshot(invoice));
  const calls=[];
  await app.checkPayment(10,'provider-parent:'+order.id, async()=>({message_id:300}),async(method,body)=>calls.push({method,body}));
  assert.deepEqual(calls,[{method:'editMessageReplyMarkup',body:{chat_id:10,message_id:201,reply_markup:{inline_keyboard:[]}}}]);
});

test('timings separate provider and SQLite without including identifiers, payloads or exceptions',async t=>{
  let now=1000000;const timings=[];
  const {app,client,setPayment}=setup(':memory:',()=>now,event=>timings.push(event));t.after(()=>app.close());
  const {order,invoice}=await prepare(app);
  const original=client.invoice;
  client.invoice=async()=>{throw Error('sensitive provider response');};
  await assert.rejects(app.payments.refresh(10,order.id));
  assert.equal(timings.at(-1).ok,false);
  client.invoice=original;setPayment(snapshot(invoice));now+=15000;
  const offset=timings.length;
  await app.payments.reconcile();
  assert.equal(timings.slice(offset).filter(v=>v.operation==='provider.invoice').length,1);
  assert.equal(timings.slice(offset).filter(v=>v.operation==='provider.payment').length,1);
  for(const name of ['provider.createInvoice','sqlite.saveInvoice','sqlite.verify'])assert.ok(timings.some(x=>x.operation===name));
  for(const timing of timings){
    assert.deepEqual(Object.keys(timing).sort(),['durationMs','ok','operation']);
    assert.ok(Number.isInteger(timing.durationMs)&&timing.durationMs>=0);
  }
  assert.doesNotMatch(JSON.stringify(timings),/sensitive|https|KURS-/);
});

test('worker delivers the invoice while a subsequent provider check is still blocked',async()=>{
  const {app,client}=setup(':memory:');
  let unblock,stop;
  const blocked=new Promise(resolve=>{unblock=resolve;});
  let checking; const started=new Promise(resolve=>{checking=resolve;});
  client.invoice=async()=>{checking();await blocked;return {};};
  const delivered=[];
  try {
    await app.handle(10,'start');await app.handle(10,'checkout');
    const order=app.store.pendingOrder(10);
    await app.handle(10,'buy-role:'+order.id+':parent');
    await app.handle(10,'provider-parent:'+order.id);
    stop=app.startWorker(async(method,body)=>{delivered.push(body);return {message_id:123};},60000);
    await started;await new Promise(resolve=>setImmediate(resolve));
    assert.equal(delivered.length,1);
    assert.match(delivered[0].text,/Счёт готов/);
  } finally { unblock();await stop?.();app.close(); }
});
