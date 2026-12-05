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
function setup(path, now = () => 1000000) {
  let invoice, payment, sequence = 41;
  const client = { async createInvoice(value) { invoice = value; const id = String(++sequence); return { id, url: 'https://sandbox.example/bill/' + id }; },
    async findInvoices() { return []; }, linkFor: id => 'https://sandbox.example/bill/' + id,
    async invoice() { return { id: '42', orderid: invoice.ref, clientid: invoice.client, pay_amount: (invoice.amount / 100).toFixed(2), paymentid: payment?.id }; },
    async payment() { return payment; } };
  const app = createLearningApplication(path, { secret: 'local', botId: 1, now, payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', client, secret } });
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
    const result = await app.handle(10, 'provider-parent:' + order.id);
    const buttons = result.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some(b => b.callback_data === 'course' && b.text === 'Начать на этом аккаунте'));
    assert.ok(buttons.some(b => b.callback_data === 'training'));
    assert.ok(buttons.some(b => b.callback_data === 'family:purchase'));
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
  assert.equal(result.reply_markup.inline_keyboard[0][0].text, 'Перейти к оплате');
  assert.match(result.text, /бот пришлёт сообщение и откроет курс/);
  let calls = 0; const original = client.invoice; client.invoice = async (...args) => { calls++; return original(...args); };
  setPayment(snapshot(invoice, 'created')); await app.payments.reconcile();
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'pending');
  await app.payments.reconcile(); assert.equal(calls, 1);
  app.close(); ({ app, client, setInvoice, setPayment } = setup(path, () => clock)); setInvoice(invoice); setPayment(snapshot(invoice));
  calls = 0; const afterRestart = client.invoice; client.invoice = async (...args) => { calls++; return afterRestart(...args); };
  await app.payments.reconcile(); assert.equal(calls, 0); clock += 60_000;
  let sent; const delivered = new Promise(resolve => { sent = resolve; });
  const stop = app.startWorker(async (method, body) => { sent({ method, body }); return { message_id: 1 }; });
  const message = await delivered; await stop();
  assert.equal(message.method, 'sendMessage'); assert.equal(message.body.chat_id, 10); assert.match(message.body.text, /Доступ к курсу открыт/);
  await app.payments.reconcile(); await app.payments.notify(notice(invoice));
  assert.equal(app.store.one('SELECT count(*) n FROM payments').n, 1);
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment'").n, 1);
  app.close(); rmSync(dir, { recursive: true, force: true });
});

test('poll skips inactive orders and roles, rejects refunds and continues after provider errors', async () => {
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
    setPayment(snapshot(d.invoice, 'partially_refunded', '1.00')); await app.payments.reconcile();
    assert.deepEqual(new Set(queried), new Set([c.order.id, d.order.id]));
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n, 0);
    assert.equal(app.store.one("SELECT count(*) n FROM learning_provider_checks WHERE outcome='partial_refund_review'").n, 1);
  } finally { app.close(); }
});

test('poll-only configuration rejects unsigned webhook notices', async () => {
  const client = { }; const app = createLearningApplication(':memory:', { secret: 'local', botId: 1,
    payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', client } });
  try { await assert.rejects(app.payments.notify(new URLSearchParams()), { status: 403 }); } finally { app.close(); }
});
