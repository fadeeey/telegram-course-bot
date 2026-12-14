import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { paykeeperLearningLiveClient } from '../src/paykeeper.mjs';

const appFor = t => {
  let now=1000;
  const app=createLearningApplication(':memory:',{secret:'promo-test',now:()=>now,config:{orderTtlMs:100},payment:{mode:'paykeeper-live',method:'',terminal:'https://merchant.example',client:{},fiscalProfile:'service_full_no_vat'}});
  t.after(()=>app.close());
  for(const id of [1,2,3]) app.store.observe({id});
  return {app, time:n=>{now=n;}};
};
test('percentage reservation computes kopecks, binds buyer, and survives refund without reuse', t=>{
  const {app,time}=appFor(t), {store:s}=app;
  s.createPromo({code:'PERSONAL',campaign:'x',percent:99,buyerId:1,expiresAt:2000});
  assert.throws(()=>s.offer(2,'PERSONAL'),{code:'invalid_promo'});
  assert.equal(s.offer(1,'PERSONAL').amount,3999);
  const order=s.checkout(1,{code:'PERSONAL',buyerRole:'athlete'});
  assert.equal(order.amount,3999);
  const invoice=app.payments.reserve(1,order.id,'athlete',{kind:'email',value:'x@example.test'});
  assert.equal(invoice.amount,3999);
  const member=s.pay(1,order.id);
  assert.equal(s.one('SELECT order_id FROM payments WHERE order_id=?',order.id).order_id,order.id);
  s.transitionOrder(s.one('SELECT * FROM orders WHERE id=?',order.id),'refunded');
  assert.equal(app.family.access(1),undefined);
  assert.throws(()=>s.offer(1,'PERSONAL'),{code:'invalid_promo'});
  time(2000); assert.throws(()=>s.offer(1,'PERSONAL'),{code:'invalid_promo'});
  assert.ok(member.id);
});
test('shared usage reserves atomically and unresolved invoice keeps a slot',t=>{
  const {app,time}=appFor(t), {store:s}=app;
  s.createPromo({code:'GROUP',campaign:'x',percent:25,kind:'group',limit:2});
  const first=s.checkout(1,{code:'GROUP',buyerRole:'athlete'});
  const second=s.checkout(2,{code:'GROUP',buyerRole:'parent'});
  assert.equal(first.amount,299925);
  assert.throws(()=>s.checkout(3,{code:'GROUP'}),{code:'promo_exhausted'});
  const invoice=app.payments.reserve(1,first.id,'athlete');
  s.run('UPDATE learning_provider_invoices SET issue_attempted=1 WHERE ref=?',invoice.ref);
  time(1100);
  s.checkout(3,{code:'GROUP'});
  assert.throws(()=>s.checkout(2,{code:'GROUP'}),{code:'promo_exhausted'});
  assert.equal(s.one('SELECT status FROM orders WHERE id=?',second.id).status,'expired');
});
test('full discount grants once without paid, invoice, payment or receipt', async t=>{
  const {app}=appFor(t), {store:s}=app;
  s.createPromo({code:'FREE',campaign:'x',percent:100});
  const order=s.checkout(1,{code:'FREE',buyerRole:'athlete'});
  assert.equal(order.amount,0);
  assert.throws(()=>s.pay(1,order.id),{code:'free_promotion_requires_redemption'});
  assert.throws(()=>app.payments.reserve(1,order.id,'athlete'));
  assert.throws(()=>app.grants.redeemPromotion(2,order.id,'athlete'));
  assert.throws(()=>app.grants.redeemPromotion(1,order.id,'parent'));
  const e=app.grants.redeemPromotion(1,order.id,'athlete');
  assert.equal(app.grants.redeemPromotion(1,order.id,'athlete').id,e.id);
  assert.equal(app.family.access(1).id,e.id);
  assert.equal(s.one('SELECT status FROM orders WHERE id=?',order.id).status,'granted');
  assert.equal(s.one('SELECT operation FROM learning_grant_audit WHERE enrollment_id=?',e.id).operation,'promotion');
  assert.equal(s.one('SELECT count(*) n FROM payments').n,0);
  assert.equal(s.one('SELECT count(*) n FROM learning_provider_invoices').n,0);
  assert.equal(s.one("SELECT count(*) n FROM learning_receipts WHERE kind='payment'").n,0);
  const sent=[]; await app.outbox.tick(async (_,data)=>{sent.push(data);return {message_id:1};},app.prepareNotice);
  assert.equal(sent.length,1);
  assert.throws(()=>s.offer(2,'FREE'),{code:'promo_exhausted'});
});

test('PayKeeper receives exact discounted amount in invoice and fiscal line', async () => {
  let fields;
  const fetcher=async (url, options) => {
    if (url.pathname === '/info/settings/token/') return new Response(JSON.stringify({token:'fixture'}),{status:200});
    fields=options.body;
    return new Response(JSON.stringify({invoice_id:'42',invoice_url:'https://merchant.example/bill/42'}),{status:200});
  };
  const client=paykeeperLearningLiveClient({terminal:'https://merchant.example',login:'fixture',password:'fixture',botUsername:'test_bot',fiscalProfile:'service_full_no_vat'},fetcher);
  await client.createInvoice({amount:3999,client:'buyer',ref:'reference',expires_at:Date.now()+60000,email:'a@example.test'});
  assert.equal(fields.get('pay_amount'),'39.99');
  const service=JSON.parse(fields.get('service_name').slice(5,-1));
  assert.equal(service[0].price,39.99);
  assert.equal(service[0].sum,39.99);
});
