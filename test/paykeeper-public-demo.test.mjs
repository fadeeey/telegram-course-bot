import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { paykeeperPublicDemoClient, paykeeperClient } from '../src/paykeeper.mjs';
import { createLearningApplication } from '../src/learning/app.mjs';
import { publicDemoNamespace, openNavigation } from '../src/telegram.mjs';

const buttons = screen => screen.reply_markup.inline_keyboard.flat();
test('public demo is opt-in only for learning and exact bot, with no preview conflict', () => {
  const valid = { paymentMode: 'public-demo', courseMode: 'learning', username: 'MyCourseRoomBot' };
  assert.equal(publicDemoNamespace(valid), 'paykeeper-public-demo');
  for (const bad of [{courseMode:'sandbox'}, {username:'anotherbot'}, {previewId:'883526910'}, {previewMethod:'card'}])
    assert.throws(() => publicDemoNamespace({...valid, ...bad}));
  assert.equal(publicDemoNamespace({...valid, paymentMode: 'sandbox'}), undefined);
  assert.equal(publicDemoNamespace({...valid, paymentMode: ''}), undefined);
  assert.throws(() => paykeeperClient({terminal:'https://demo.paykeeper.ru',login:'demo',password:'demo'}));
});
test('public demo offers normal prices for two users and opens only on verified provider payment', async () => {
  const invoices = new Map(), payments = new Map(), requests = []; let next = 41;
  const fetcher = async (url, options) => {
    requests.push({ url: String(url), options }); assert.equal(url.origin, 'https://demo.paykeeper.ru'); assert.equal(options.redirect, 'error');
    let payload;
    switch (url.pathname) {
      case '/info/settings/token/': payload = {token:'fixture'}; break;
      case '/change/invoice/preview/': {
        const f = options.body, number = String(++next);
        invoices.set(number, { id:number, orderid:f.get('orderid'), clientid:f.get('clientid'), pay_amount:f.get('pay_amount'), currency:'RUB' });
        payload = { invoice_id:number, invoice_url:`https://demo.paykeeper.ru/bill/${number}` }; break;
      }
      case '/info/invoice/byid/': payload = invoices.get(url.searchParams.get('id')); break;
      case '/info/payments/byid/': payload = payments.get(url.searchParams.get('id')); break;
      default: assert.fail(`unexpected path ${url.pathname}`);
    }
    return {ok:true, json:async()=>payload};
  };
  const dir = mkdtempSync(join(tmpdir(), 'public-demo-')), path = join(dir, 'learning.sqlite');
  const secret = 'a'.repeat(64);
  const issuedCode = spawnSync(process.execPath, ['src/learning/manage.mjs', path, 'issue', 'fixture', '1', '30'], { env: { ...process.env, LEARNING_SECRET: secret }, encoding:'utf8' });
  assert.equal(issuedCode.status, 0);
  const promoCode = issuedCode.stdout.trim().split(' ')[1]; assert.match(promoCode, /^AMD-[A-F0-9]{20}$/);
  const app = createLearningApplication(path, { secret, botId:1, username:'MyCourseRoomBot', now:()=>1000000,
    payment:{mode:'public-demo',method:'card',terminal:'https://demo.paykeeper.ru',client:paykeeperPublicDemoClient('MyCourseRoomBot',fetcher)} });
  try {
    const issued = [];
    for (const [id, amount, code] of [[1001,399900,null],[1002,299900,promoCode]]) {
      const history = [];
      history.push(await app.handle(id,'start',undefined,{user:{first_name:'Private'}}));
      history.push(await app.handle(id,'buy'));
      assert.match(history.at(-1).text,/3\s999 ₽/); assert.match(history.at(-1).text,/2\s999 ₽/);
      if (code) { await app.handle(id,'promo'); history.push(await app.handle(id,'input',code)); }
      else history.push(await app.handle(id,'checkout'));
      const order = app.store.pendingOrder(id); assert.equal(order.amount,amount);
      history.push(await app.handle(id,`buy-role:${order.id}:${code ? 'parent':'athlete'}`));
      await app.handle(id,`provider-${code ? 'parent':'athlete'}:${order.id}`);
      await app.payments.reconcile();
      const screen = await app.handle(id,`provider-${code ? 'parent':'athlete'}:${order.id}`); history.push(screen);
      const link = buttons(screen).find(b=>b.text==='💳 Перейти к оплате').url;
      assert.match(link,/^https:\/\/demo\.paykeeper\.ru\/bill\/\d+\?pstype=testgw$/);
      assert.doesNotMatch(history.map(s=>s?.text).join(' '),/тестов|капч|10 ₽|условн/i);
      const row = app.store.one('SELECT * FROM learning_provider_invoices WHERE order_id=?',order.id);
      assert.equal(row.amount,amount); assert.match(row.client, /^[a-f0-9-]{36}$/); assert.doesNotMatch(row.client, /tg_|Private/);
      assert.match(row.ref, /^KURS-[a-f0-9-]{36}$/);
      const snapshot = invoices.get(row.invoice); assert.equal(snapshot.pay_amount,(amount/100).toFixed(2));
      snapshot.paymentid = String(500+id); payments.set(snapshot.paymentid,{...snapshot,id:snapshot.paymentid,status:'created',refund_amount:'0.00'});
      const legacyReturn = await app.handle(id,'start','payment');
      assert.doesNotMatch(legacyReturn.text, /Как тебя зовут/);
      assert.equal(app.store.pendingOrder(id).id, order.id);
      assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
      const payment = payments.get(snapshot.paymentid); payment.status='success'; payment.pay_amount='10.00';
      await app.payments.refresh(id,order.id).catch(()=>{}); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
      payment.pay_amount = snapshot.pay_amount; payment.currency='USD';
      await app.payments.refresh(id,order.id).catch(()=>{}); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
      payment.currency='RUB'; payment.clientid='wrong-client';
      await app.payments.refresh(id,order.id).catch(()=>{}); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
      payment.clientid=snapshot.clientid; payment.orderid='wrong-ref';
      await app.payments.refresh(id,order.id).catch(()=>{}); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
      payment.orderid=snapshot.orderid; snapshot.id='999';
      await app.payments.refresh(id,order.id); assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
      snapshot.id=row.invoice; await app.payments.reconcile(); await app.payments.refresh(id,order.id);
      assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'paid');
      assert.equal(app.store.one('SELECT count(*) n FROM outbox WHERE key=?',`payment-open:${order.id}`).n,1);
      const notices=[]; await app.outbox.tick(async (_method, body) => { notices.push(body.chat_id); return {message_id:1}; }, app.prepareNotice);
      assert.deepEqual(notices, [id]);
      assert.equal(app.store.curriculum(app.family.access(id).id).lessons.length,6);
      issued.push(row);
    }
    assert.notEqual(issued[0].ref,issued[1].ref); assert.notEqual(issued[0].client,issued[1].client);
    const outgoing = requests.filter(r=>r.options.body).map(r=>r.options.body.toString()).join(' ');
    assert.doesNotMatch(outgoing,/tg_|Private|%40|email|phone/i);
    const service = JSON.parse(requests.find(r=>r.options.body).options.body.get('service_name'));
    assert.equal(service.service_name,'Психология в горных лыжах');
    for (const request of requests.filter(r=>r.options.body)) {
      const fields = request.options.body;
      assert.equal(fields.has('user_result_callback'), false);
      assert.equal(Object.hasOwn(JSON.parse(fields.get('service_name')), 'user_result_callback'), false);
      assert.doesNotMatch(decodeURIComponent(fields.toString()), /t\.me\//i);
    }
  } finally {app.close(); rmSync(dir,{recursive:true,force:true});}
});

test('public namespace keeps learning and navigation separate from existing state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'public-demo-state-'));
  try {
    const pub = join(dir, publicDemoNamespace({ paymentMode:'public-demo',courseMode:'learning',username:'MyCourseRoomBot' })); mkdirSync(pub);
    for (const [location, value] of [[dir, 'main'], [pub, 'public']]) {
      const app = createLearningApplication(join(location, 'learning.sqlite'), {secret:'fixture',botId:1});
      const nav = openNavigation(join(location, 'navigation.sqlite'), 1);
      assert.equal(app.store.account(123), undefined); assert.equal(nav.get(123), undefined);
      app.store.observe({id:123,name:value}); nav.set(123,value === 'main' ? 100 : 200); app.close(); nav.close();
    }
    const main = createLearningApplication(join(dir, 'learning.sqlite'), {secret:'fixture',botId:1});
    const mainNav = openNavigation(join(dir, 'navigation.sqlite'), 1);
    assert.equal(main.store.account(123).name,'main'); assert.equal(mainNav.get(123),100);
    main.close(); mainNav.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
