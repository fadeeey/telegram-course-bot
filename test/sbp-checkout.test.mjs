import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { existingInvoiceSbpLink } from '../src/paykeeper-sbp.mjs';

const context = id => ({ chatType: 'private', chat: { id, type: 'private' }, user: { id } });
const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
test('existing invoice SBP uses one unauthenticated bounded request and validates QR link', async () => {
  const calls = [];
  const link = await existingInvoiceSbpLink({ terminal: 'https://merchant.example/', invoiceId: '42', fetcher: async (url, opts) => { calls.push({url: String(url), opts}); return json({qr_link:'https://qr.nspk.ru/ABC?type=01'}); } });
  assert.equal(link, 'https://qr.nspk.ru/ABC?type=01');
  assert.equal(calls[0].url, 'https://merchant.example/bill/42?pstype=sbp_default&returnFormat=json');
  assert.equal(calls[0].opts.redirect, 'error'); assert.equal(calls[0].opts.credentials, 'omit');
  assert.equal(calls[0].opts.headers.authorization, undefined);
  for (const response of [json({qr_link:'https://qr.nspk.ru.evil.test/ABC'}), json({other:'https://qr.nspk.ru/ABC'}), json({qr_link:'https://qr.nspk.ru/ABC#bad'}), new Response('x'.repeat(17000), {headers:{'content-type':'application/json'}})]) {
    await assert.rejects(existingInvoiceSbpLink({ terminal:'https://merchant.example/', invoiceId:'42', fetcher:async()=>response }));
  }
});
test('SBP is opt-in, bound to active buyer and invoice, and falls back without creating another', async () => {
  let response = { qr_link: 'https://qr.nspk.ru/ABC' }, calls = 0;
  const app = createLearningApplication(':memory:', { secret:'fixture', botId:1, username:'test_bot', now:()=>1000000, config:{environment:'paykeeper-live-test', standardPrice:10000, amdPrice:10000}, payment:{mode:'paykeeper-live-test',terminal:'https://merchant.example/',method:'',client:{},fiscalProfile:'service_full_no_vat',allowedOwner:11,additionalAllowedOwner:22,sbpEnabled:true,sbpFetcher:async()=>{calls++;return json(response);}} });
  try {
    app.store.observe({id:11}); const order = app.store.checkout(11,{buyerRole:'parent'});
    app.payments.reserve(11,order.id,'parent');
    app.store.run("UPDATE learning_provider_invoices SET invoice='42',url='https://merchant.example/bill/42' WHERE order_id=?",order.id);
    const action = 'sbp-parent:' + order.id;
    assert.equal(await app.handle(22,action,undefined,context(22)), undefined);
    assert.equal(await app.handle(33,action,undefined,context(33)), undefined);
    assert.equal(calls,0);
    const result = await app.handle(11,action,undefined,context(11));
    assert.equal(result.reply_markup.inline_keyboard[0][0].url,'https://qr.nspk.ru/ABC');
    assert.equal(result.reply_markup.inline_keyboard[1][0].url,'https://merchant.example/bill/42');
    assert.equal(result.reply_markup.inline_keyboard[1][0].text,'💳 Оплатить картой');
    assert.match(result.text,/При включённом VPN страница оплаты картой или переход в банк через СБП могут не открыться\./);
    response = {unknown:'value'};
    const fallback = await app.handle(11,action,undefined,context(11));
    assert.match(fallback.text,/СБП сейчас недоступна/);
    assert.equal(fallback.reply_markup.inline_keyboard[0][0].url,'https://merchant.example/bill/42');
    assert.equal(fallback.reply_markup.inline_keyboard[0][0].text,'💳 Оплатить картой');
    assert.equal(app.store.one('SELECT count(*) n FROM learning_provider_invoices').n,1);
    app.store.run("UPDATE orders SET status='cancelled' WHERE id=?",order.id);
    assert.match((await app.handle(11,action,undefined,context(11))).text,/недоступен/); assert.equal(calls,2);
  } finally { app.close(); }
});

test('production checkout opt-in reuses the active invoice at its actual amount; default is off', async () => {
  for (const enabled of [false, true]) {
    let calls=0;
    const app = createLearningApplication(':memory:', { secret:'fixture', botId:1, username:'production_bot', now:()=>1000000, config:{environment:'paykeeper-live'}, payment:{mode:'paykeeper-live',terminal:'https://merchant.example/',method:'',client:{},fiscalProfile:'service_full_no_vat',sbpEnabled:enabled,sbpFetcher:async()=>{calls++;return json({qr_link:'https://qr.nspk.ru/XYZ'});}} });
    try {
      app.store.observe({id:11}); const order=app.store.checkout(11,{buyerRole:'parent'});
      app.payments.reserve(11,order.id,'parent');
      app.store.run("UPDATE learning_provider_invoices SET invoice='42',url='https://merchant.example/bill/42' WHERE order_id=?",order.id);
      const notice=app.prepareNotice({kind:'payment-invoice',recipient:11,data:{order_id:order.id}});
      assert.equal(notice.reply_markup.inline_keyboard.some(row=>row[0].callback_data?.startsWith('sbp-')),enabled);
      assert.equal(notice.reply_markup.inline_keyboard[0][0].text, enabled ? '💳 Оплатить картой' : '💳 Перейти к оплате');
      if (enabled) assert.match(notice.text,/При включённом VPN страница оплаты картой или переход в банк через СБП могут не открыться\./);
      const result=await app.handle(11,'sbp-parent:'+order.id,undefined,context(11));
      if(enabled) assert.equal(result.reply_markup.inline_keyboard[0][0].url,'https://qr.nspk.ru/XYZ');
      else assert.equal(result,undefined);
      assert.equal(calls,Number(enabled));
    } finally {app.close();}
  }
});
