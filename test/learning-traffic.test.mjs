import assert from 'node:assert/strict';
import test from 'node:test';
import { createLearningApplication } from '../src/learning/app.mjs';
import { learningLessons } from '../src/learning/config.mjs';
import { telegramDialog } from '../src/telegram.mjs';

const ctx = id => ({ chatType: 'private', chat: { id, type: 'private' } });
const buttons = screen => screen.reply_markup.inline_keyboard.flat();
const callback = (view, prefix) => buttons(view).find(b => b.callback_data?.startsWith('owner:traffic:' + prefix)).callback_data;
function setup(t) {
  let now = Date.parse('2026-12-19T20:59:00Z');
  const app = createLearningApplication(':memory:', { secret: 'fixture', username: 'CourseBot', ownerIds: new Set([99]), media: new Map([[learningLessons[0].clip, {}]]), now: () => now });
  t.after(() => app.close());
  const owner = (action, input) => app.handle(99, action, input, ctx(99));
  const create = name => {
    owner('owner:traffic:new');
    const view = owner('input', name);
    const url = buttons(view).find(b => b.copy_text).copy_text.text;
    assert.ok(view.text.includes(url));
    assert.match(url, /^https:\/\/t.me\/CourseBot\?start=src_[0-9a-f]{32}$/);
    return url.split('src_')[1];
  };
  return { app, owner, create, advance: ms => { now += ms; } };
}

test('private owner only, copy button, rename and archive retain link and attribution', t => {
  const { app, owner, create } = setup(t);
  assert.ok(buttons(owner('admin')).some(b => b.callback_data === 'owner:traffic'));
  assert.match(app.handle(12, 'owner:traffic:new', undefined, ctx(12)).text, /владельцу/);
  owner('owner:traffic:new');
  assert.match(app.handle(99, 'input', 'secret', { chatType: 'group' }).text, /личном/);
  assert.match(owner('input', 'bad\nname').text, /одну строку/);
  assert.equal(app.store.one('SELECT count(*) n FROM learning_sources').n, 0);
  const key = create('Реклама');
  app.handle(12, 'start', 'src_' + key);
  app.handle(13, 'start', 'src_' + key);
  const card = owner(callback(owner('owner:traffic:list'), 'card:'));
  assert.match(card.text, /Новые пользователи: 1/);
  owner(callback(card, 'rename:'));
  const renamed = owner('input', 'Новости');
  assert.ok(renamed.text.includes('Новости') && renamed.text.includes(key));
  const confirmation = owner(callback(renamed, 'archive:'));
  owner(callback(confirmation, 'confirm:'));
  assert.equal(buttons(owner('owner:traffic:list')).some(b => b.text.includes('Новости')), false);
  assert.match(owner(callback(owner('owner:traffic:saved'), 'card:')).text, /Новые пользователи: 1/);
  assert.equal(app.store.account(12).source, 'direct');
  assert.equal(app.store.account(13).source, key);
  assert.equal(app.audience.summary().bySource.find(s => s.source === key).source_name, 'Новости');
});

test('Telegram first start wins, malformed or unknown links are direct and existing sources still work', async t => {
  const { app, create } = setup(t);
  const key = create('Канал'), other = create('Сайт');
  const handle = telegramDialog(async () => ({ message_id: 7 }), 'CourseBot', new Blob(), undefined, { courseFlow: app.handle, learning: true, release: true });
  const start = (id, value) => handle({ message: { chat: { id, type: 'private' }, from: { id }, text: '/start src_' + value } });
  await start(21, key);
  await start(21, other);
  await start(22, 'a'.repeat(32));
  await start(23, 'amd');
  assert.equal(app.store.account(21).source, key);
  assert.equal(app.store.account(22).source, 'direct');
  assert.equal(app.store.account(23).source, 'amd');
});

test('registration cohorts, unique funnel, promo purchase, full refund and repeat purchase do not multiply totals', t => {
  const { app, owner, create, advance } = setup(t);
  const key = create('Партнёр'), s = app.store;
  app.handle(1, 'start', 'src_' + key);
  app.handle(1, 'demo');
  app.handle(1, 'demo');
  app.handle(1, 'demo_done');
  s.createPromo({ code: 'SALE', campaign: 'Test', percent: 50, kind: 'group', limit: 1 });
  const order = s.checkout(1, { buyerRole: 'athlete', code: 'SALE' });
  s.pay(1, order.id);
  s.transitionOrder(s.one('SELECT * FROM orders WHERE id=?', order.id), 'refunded');
  const second = s.checkout(1, { buyerRole: 'athlete' });
  s.pay(1, second.id);
  advance(120000);
  app.handle(2, 'start', 'src_' + key);
  const card = owner('owner:traffic:card:' + key);
  for (const label of ['Начали бесплатный урок', 'Завершили бесплатный урок', 'Создали счёт', 'Оплатили курс', 'Возвратов']) assert.ok(card.text.includes(label + ': 1'), card.text);
  assert.match(card.text, /Конверсия в оплату: 50%/);
  assert.match(card.text, /Сумма оплат: 5\s998,5 ₽/);
  assert.match(card.text, /Сумма возвратов: 1\s999,5 ₽/);
  assert.match(card.text, /После возвратов: 3\s999 ₽/);
  assert.match(owner('owner:traffic:card:' + key + ':1').text, /Новые пользователи: 1/);
  assert.match(owner('owner:traffic:stats:7').text, /Прямые входы/);
  assert.match(owner('owner:traffic:stats:30').text, /Партнёр\nНовые пользователи: 2/);
  advance(7 * 86400000);
  assert.match(owner('owner:traffic:stats:7').text, /Партнёр\nНовые пользователи: 0/);
});

test('list and report paginate safely with long names', t => {
  const { create, owner } = setup(t);
  for (let i = 0; i < 9; i++) create(String(i).repeat(80));
  const list = owner('owner:traffic:list');
  assert.ok(buttons(owner(callback(list, 'list:1'))).some(b => b.text.includes('0000')));
  const stats = owner('owner:traffic:stats:all');
  assert.ok(stats.text.length < 4096);
  assert.ok(owner(callback(stats, 'stats:all:1')).text.includes('0000'));
});

test('only an issued provider invoice counts, not a local order or a reservation', async t => {
  const app = createLearningApplication(':memory:', {
    secret: 'fixture', username: 'CourseBot', ownerIds: new Set([99]),
    payment: { mode: 'sandbox', terminal: 'https://sandbox.example/', secret: 'test',
      client: { async createInvoice() { return { id: '42', url: 'https://sandbox.example/bill/42' }; } } },
  });
  t.after(() => app.close());
  const stats = () => app.handle(99, 'owner:traffic:stats:all', undefined, ctx(99)).text;
  app.handle(3, 'start');
  app.handle(3, 'checkout');
  const order = app.store.pendingOrder(3);
  app.handle(3, 'buy-role:' + order.id + ':parent');
  app.handle(3, 'provider-parent:' + order.id);
  assert.match(stats(), /Создали счёт: 0/);
  await app.payments.reconcile();
  assert.match(stats(), /Создали счёт: 1/);
  assert.match(stats(), /Оплатили курс: 0/);
});
