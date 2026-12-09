import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paykeeperClient, paykeeperDemoClient } from '../src/paykeeper.mjs';
import { createLearningApplication } from '../src/learning/app.mjs';
import { openLearningStore } from '../src/learning/store.mjs';
import { createOutbox } from '../src/learning/outbox.mjs';
import { previewTarget, previewDirectoryName, telegramDialog, openNavigation } from '../src/telegram.mjs';

const id = 883526910;
test('preview dispatch requires the exact private chat and sender', () => {
  assert.ok(previewTarget({ message: { chat: { id, type: 'private' }, from: { id } } }, id));
  assert.ok(previewTarget({ callback_query: { message: { chat: { id, type: 'private' } }, from: { id } } }, id));
  assert.ok(previewTarget({ my_chat_member: { chat: { id, type: 'private' } } }, id));
  assert.ok(!previewTarget({ message: { chat: { id, type: 'private' }, from: { id: 1 } } }, id));
  assert.ok(!previewTarget({ callback_query: { message: { chat: { id: 1, type: 'private' } }, from: { id } } }, id));
});
test('demo transport confines links, sends opaque refs and uses only SBP test gateway', async () => {
  const requests = [];
  const client = paykeeperDemoClient('MyCourseRoomBot', async (url, options) => {
    requests.push({ url: String(url), options });
    return { ok: true, json: async () => requests.length === 1 ? { token: 'fixture' } : { invoice_id: '42', invoice_url: 'https://demo.paykeeper.ru/bill/42' } };
  });
  const invoice = { amount: 1000, client: 'random-client', ref: 'random-order', expires_at: 1700000000000 };
  assert.equal((await client.createInvoice(invoice)).url, 'https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw');
  const fields = requests[1].options.body;
  assert.equal(fields.get('clientid'), 'random-client'); assert.equal(fields.get('pay_amount'), '10.00');
  assert.equal(JSON.parse(fields.get('service_name')).user_result_callback, 'https://t.me/MyCourseRoomBot?start=payment');
  assert.equal(requests[1].options.redirect, 'error');
  assert.equal(client.linkFor('42'), 'https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw');
  assert.throws(() => client.linkFor('42/evil'));
  assert.throws(() => paykeeperClient({ terminal: 'https://demo.paykeeper.ru', login: 'demo', password: 'demo' }));
});
test('main queue defers preview recipient before and after preparation without blocking others', async () => {
  let now = 1000000; const store = openLearningStore(':memory:', { secret: 'fixture', now: () => now });
  const outbox = createOutbox(store, { excludedRecipient: id });
  for (const [key, recipient] of [['a', id], ['b', 1], ['c', 2]]) outbox.enqueue({ key, recipient, kind: 'payment' });
  const sent = [];
  await outbox.tick(async (_method, body) => { sent.push(body.chat_id); return { message_id: 1 }; }, job => ({ text: job.key, recipient: job.key === 'b' ? id : job.recipient }));
  assert.deepEqual(sent, [2]);
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?', 'a').status, 'pending');
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?', 'b').status, 'pending');
  now += 60001;
  await createOutbox(store).tick(async (_method, body) => { sent.push(body.chat_id); return { message_id: 2 }; }, job => ({ text: job.key }));
  assert.deepEqual(sent, [2, id, id]); store.close();
});
test('demo invoice uses random client, created is not payment, captured proof enqueues once', async () => {
  let value, status = 'created';
  const client = { createInvoice: async invoice => { value = invoice; return { id: '42', url: 'https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw' }; },
    invoice: async () => ({ id: '42', orderid: value.ref, clientid: value.client, pay_amount: '10.00', paymentid: '55' }),
    payment: async () => ({ id: '55', orderid: value.ref, clientid: value.client, pay_amount: '10.00', refund_amount: '0.00', status }),
    findInvoices: async () => [], linkFor: n => `https://demo.paykeeper.ru/bill/${n}?pstype=sbp_testgw` };
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, now: () => 1000000,
    config: { standardPrice: 1000, amdPrice: 1000, environment: 'learning-sandbox' },
    payment: { mode: 'demo-preview', client, terminal: 'https://demo.paykeeper.ru' } });
  await app.handle(id, 'start'); await app.handle(id, 'checkout'); const order = app.store.pendingOrder(id);
  await app.handle(id, `buy-role:${order.id}:parent`); await app.handle(id, `provider-parent:${order.id}`);
  await app.payments.reconcile(); const screen = await app.handle(id, `provider-parent:${order.id}`);
  assert.match(screen.text, /капчу/); assert.doesNotMatch(value.client, /883526910|tg_/); assert.equal(value.amount, 1000);
  await app.handle(id, 'start', 'payment'); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'pending');
  status = 'success'; await app.handle(id, 'start', 'payment'); await app.payments.refresh(id, order.id);
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment'").n, 1); app.close();
});
test('demo recovery validates numeric invoice URL and binds it to invoice id', async () => {
  let value; const client = { createInvoice: async invoice => { value = invoice; const { AppError } = await import('../src/store.mjs'); throw new AppError(503, 'lost'); },
    findInvoices: async () => [{ id: '42', orderid: value.ref, clientid: value.client, pay_amount: '10.00' }],
    linkFor: () => 'https://demo.paykeeper.ru/bill/43?pstype=sbp_testgw', invoice: async () => ({}) };
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, now: () => 1000000,
    config: { standardPrice: 1000, amdPrice: 1000, environment: 'learning-sandbox' },
    payment: { mode: 'demo-preview', client, terminal: 'https://demo.paykeeper.ru' } });
  await app.handle(id, 'start'); await app.handle(id, 'checkout'); const order = app.store.pendingOrder(id);
  await app.handle(id, `buy-role:${order.id}:parent`); await app.handle(id, `provider-parent:${order.id}`);
  await app.payments.reconcile();
  app.store.run('UPDATE learning_provider_invoices SET issue_due_at=0 WHERE order_id=?', order.id);
  await app.payments.reconcile();
  const bad = await app.handle(id, `provider-parent:${order.id}`);
  assert.ok(!bad.reply_markup.inline_keyboard.flat().some(button => button.url));
  client.linkFor = () => 'https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw';
  app.store.run('UPDATE learning_provider_invoices SET issue_due_at=0 WHERE order_id=?', order.id);
  await app.payments.reconcile();
  const recovered = await app.handle(id, `provider-parent:${order.id}`);
  assert.equal(recovered.reply_markup.inline_keyboard[0][0].url, 'https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw'); app.close();
});

test('preview and main navigation reject each others stale buttons after rollback', async () => {
  const calls = []; const mainNav = new Map([[id, 100]]), demoNav = new Map([[id, 200]]);
  const call = async (method, body) => calls.push({ method, body });
  const main = telegramDialog(call, 'MyCourseRoomBot', new Blob(['x']), mainNav);
  const demo = telegramDialog(call, 'MyCourseRoomBot', new Blob(['x']), demoNav);
  const click = message_id => ({ callback_query: { id: 'q', from: { id }, message: { chat: { id, type: 'private' }, message_id }, data: 'help' } });
  await demo(click(100)); assert.match(calls.at(-1).body.text, /актуальное меню/);
  await main(click(200)); assert.match(calls.at(-1).body.text, /актуальное меню/);
  await main(click(100)); assert.equal(calls.at(-2).method, 'editMessageText');
});
test('block opening reaches newly linked athlete but stays pending when effective recipient is preview', async () => {
  for (const [buyer, athlete] of [[id, 2], [2, id]]) {
    let now = 1000000;
    const media = new Map();
    const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, now: () => now, media, excludedRecipient: id });
    try {
      for (const lesson of app.store.config.lessons) media.set(lesson.clip, {});
      app.store.observe({ id: buyer }); app.store.observe({ id: athlete });
      const member = app.store.pay(buyer, app.store.checkout(buyer, { buyerRole: 'parent' }).id);
      app.blocks.open(buyer, 'lesson-1'); app.blocks.watch(buyer, 'lesson-1');
      app.blocks.homework(buyer, 'lesson-1', 'done'); app.blocks.finish(buyer, 'lesson-1');
      const key = `block-open:${member.id}:lesson-2`;
      assert.equal(app.store.one('SELECT recipient FROM outbox WHERE key=?', key).recipient, buyer);
      const invitation = app.family.createInvite(buyer), request = app.family.request(athlete, invitation.token);
      const verified = app.family.verify(buyer, invitation.id, request.code);
      app.family.confirm(buyer, verified.id, verified.version);
      now += 7 * 86400000;
      const sent = [];
      const send = async (_method, payload) => { sent.push(payload.chat_id); return { message_id: 1 }; };
      for (let i = 0; i < 6; i++) { await app.outbox.tick(send, app.prepareNotice); now += 60000; }
      const row = app.store.one('SELECT status,attempts,recipient FROM outbox WHERE key=?', key);
      if (athlete === id) {
        assert.deepEqual(sent, []); assert.equal(row.status, 'pending'); assert.equal(row.attempts, 0); assert.equal(row.recipient, id);
      } else {
        assert.deepEqual(sent, [athlete]); assert.equal(row.status, 'sent'); assert.equal(row.recipient, athlete);
      }
    } finally { app.close(); }
  }
});
test('card preview has its own path and only the documented test gateway', async () => {
  assert.equal(previewDirectoryName(), 'paykeeper-demo-preview-883526910');
  assert.equal(previewDirectoryName('sbp'), 'paykeeper-demo-preview-883526910');
  assert.equal(previewDirectoryName('card'), 'paykeeper-demo-preview-883526910-card');
  assert.throws(() => previewDirectoryName('testgw'));
  assert.throws(() => paykeeperDemoClient('MyCourseRoomBot', fetch, '127'));
  const requests = [];
  const client = paykeeperDemoClient('MyCourseRoomBot', async (url, options) => {
    requests.push({ url: String(url), options });
    return { ok: true, json: async () => requests.length === 1 ? { token: 't' } : { invoice_id: '42', invoice_url: 'https://demo.paykeeper.ru/bill/42' } };
  }, 'card');
  const invoice = { amount: 1000, client: 'random-client', ref: 'random-order', expires_at: 1700000000000 };
  assert.equal((await client.createInvoice(invoice)).url, 'https://demo.paykeeper.ru/bill/42?pstype=testgw');
  assert.equal(client.linkFor('42'), 'https://demo.paykeeper.ru/bill/42?pstype=testgw');
  assert.equal(requests[0].url, 'https://demo.paykeeper.ru/info/settings/token/');
  assert.equal(requests[1].url, 'https://demo.paykeeper.ru/change/invoice/preview/');
  assert.equal(requests[1].options.redirect, 'error');
  assert.equal(requests[1].options.body.get('pay_amount'), '10.00');
  assert.equal(requests[1].options.body.get('clientid'), 'random-client');
  assert.throws(() => client.linkFor('42?x=1'));
  const invalid = paykeeperDemoClient('MyCourseRoomBot', async () => ({ ok: true, json: async () => ({ token: 't', invoice_id: '42', invoice_url: 'https://evil.example/bill/42' }) }), 'card');
  await assert.rejects(invalid.createInvoice(invoice));
});
test('card recovery rejects different gateway and confirms only captured payment once', async () => {
  let value, status = 'created', recovered = 'https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw';
  const client = { createInvoice: async invoice => { value = invoice; const { AppError } = await import('../src/store.mjs'); throw new AppError(503, 'lost'); },
    findInvoices: async () => [{ id: '42', orderid: value.ref, clientid: value.client, pay_amount: '10.00' }],
    linkFor: () => recovered,
    invoice: async () => ({ id: '42', orderid: value.ref, clientid: value.client, pay_amount: '10.00', paymentid: '55' }),
    payment: async () => ({ id: '55', orderid: value.ref, clientid: value.client, pay_amount: '10.00', refund_amount: '0.00', status }) };
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, now: () => 1000000,
    config: { standardPrice: 1000, amdPrice: 1000, environment: 'learning-sandbox' },
    payment: { mode: 'demo-preview', method: 'card', client, terminal: 'https://demo.paykeeper.ru' } });
  try {
    await app.handle(id, 'start'); await app.handle(id, 'checkout'); const order = app.store.pendingOrder(id);
    await app.handle(id, `buy-role:${order.id}:parent`); await app.handle(id, `provider-parent:${order.id}`);
    await app.payments.reconcile();
    for (const bad of ['https://demo.paykeeper.ru/bill/42?pstype=sbp_testgw', 'https://demo.paykeeper.ru/bill/42?pstype=testgw&x=1', 'https://evil.example/bill/42?pstype=testgw', 'https://demo.paykeeper.ru/bill/43?pstype=testgw']) {
      recovered = bad; app.store.run('UPDATE learning_provider_invoices SET issue_due_at=0 WHERE order_id=?', order.id); await app.payments.reconcile(); const screen = await app.handle(id, `provider-parent:${order.id}`);
      assert.ok(!screen.reply_markup.inline_keyboard.flat().some(button => button.url));
    }
    recovered = 'https://demo.paykeeper.ru/bill/42?pstype=testgw';
    app.store.run('UPDATE learning_provider_invoices SET issue_due_at=0 WHERE order_id=?', order.id); await app.payments.reconcile();
    const screen = await app.handle(id, `provider-parent:${order.id}`);
    assert.match(screen.text, /Тестовая карта PayKeeper/); assert.match(screen.text, /капчу/);
    assert.equal(screen.reply_markup.inline_keyboard[0][0].url, recovered);
    assert.doesNotMatch(value.client, /883526910|tg_/); assert.equal(value.amount, 1000);
    await app.handle(id, 'start', 'payment'); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'pending');
    status = 'success'; await app.handle(id, 'start', 'payment'); await app.payments.refresh(id, order.id);
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment'").n, 1);
  } finally { app.close(); }
});

test('card and SBP persist independent learning and navigation data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-method-'));
  try {
    for (const [method, message] of [['sbp', 100], ['card', 200]]) {
      const path = join(dir, previewDirectoryName(method)); mkdirSync(path);
      const app = createLearningApplication(join(path, 'learning.sqlite'), { secret: 'fixture', botId: 1 });
      const nav = openNavigation(join(path, 'navigation.sqlite'), 1);
      assert.equal(app.store.account(id), undefined); assert.equal(nav.get(id), undefined);
      app.store.observe({ id, name: method }); nav.set(id, message); app.close(); nav.close();
    }
    for (const [method, message] of [['sbp', 100], ['card', 200]]) {
      const path = join(dir, previewDirectoryName(method));
      const app = createLearningApplication(join(path, 'learning.sqlite'), { secret: 'fixture', botId: 1 });
      const nav = openNavigation(join(path, 'navigation.sqlite'), 1);
      assert.equal(app.store.account(id).name, method); assert.equal(nav.get(id), message); app.close(); nav.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
