import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateLive } from '../src/runtime/live.mjs';
import { createLearningApplication } from '../src/learning/app.mjs';
import { paykeeperLearningLiveClient } from '../src/paykeeper.mjs';

const contract={environment:'production',courseMode:'learning',paymentMode:'paykeeper-live'};
const env={LEARNING_PAYMENT_MODE:'paykeeper-live',PAYKEEPER_LIVE_CONFIRMED:'1',PAYKEEPER_TERMINAL_MODE:'live',PAYKEEPER_FISCAL_PROFILE:'service_full_no_vat',PAYKEEPER_TERMINAL_URL:'https://merchant.example/',PAYKEEPER_API_LOGIN:'fixture',PAYKEEPER_API_PASSWORD:'fixture'};
test('production live validator rejects unsafe, mixed or unconfirmed configurations',()=>{
  assert.deepEqual(validateLive(contract,env),{origin:'https://merchant.example'});
  for(const [key,value] of [['PAYKEEPER_LIVE_CONFIRMED',''],['PAYKEEPER_TERMINAL_MODE','sandbox'],['PAYKEEPER_FISCAL_PROFILE',''],['PAYKEEPER_API_LOGIN',''],['PAYKEEPER_API_PASSWORD',''],['PAYKEEPER_TERMINAL_URL','http://merchant.example/'],['PAYKEEPER_TERMINAL_URL','https://demo.paykeeper.ru/'],['PAYKEEPER_TERMINAL_URL','https://merchant.example/path'],['PAYKEEPER_TERMINAL_URL','https://127.0.0.1/'],['PAYKEEPER_TERMINAL_URL','https://user@merchant.example/'],['PAYKEEPER_SANDBOX_CONFIRMED',''],['PAYKEEPER_SANDBOX_PSTYPE','sbp'],['PAYKEEPER_LIVE_TEST_RUN_ID','x'],['PAYKEEPER_LIVE_TEST_TELEGRAM_ID','11'],['PAYKEEPER_DEMO_PREVIEW_METHOD','card'],['PAYKEEPER_POST_SECRET','secret'],['COURSE_USE_FIXTURES','0'],['PAYKEEPER_TEST_AMOUNT_KOPECKS','10000'],['PAYKEEPER_SANDBOX_UNKNOWN','']]) assert.throws(()=>validateLive(contract,{...env,[key]:value}),key);
  for(const c of [{...contract,environment:'staging'},{...contract,courseMode:'demo'},{...contract,paymentMode:'sandbox'}])assert.throws(()=>validateLive(c,env));
});

test('production accepts independent normal and promo purchases, checks receipts and verified refunds',async()=>{
  let now=1000000,sequence=40;const invoices=new Map(),paid=new Map(),calls=[];
  const fetcher=async(target,options)=>{const u=new URL(target),form=options.body?Object.fromEntries(new URLSearchParams(options.body)):{};calls.push({path:u.pathname,form});let data;
    if(u.pathname==='/info/settings/token/')data={token:'fixture'};
    else if(u.pathname==='/change/invoice/preview/'){const id=String(++sequence);invoices.set(id,form);data={invoice_id:id,invoice_url:`https://merchant.example/bill/${id}`};}
    else if(u.pathname==='/info/invoice/byid/'){const id=u.searchParams.get('id'),v=invoices.get(id);data={id,orderid:v.orderid,clientid:v.clientid,pay_amount:v.pay_amount,paymentid:paid.has(id)?String(Number(id)+100):undefined};}
    else if(u.pathname==='/info/payments/byid/'){const id=String(Number(u.searchParams.get('id'))-100),v=invoices.get(id),state=paid.get(id);data={id:String(Number(id)+100),orderid:v.orderid,clientid:v.clientid,pay_amount:state.amount??v.pay_amount,status:state.status,refund_amount:state.refund};}
    else if(u.pathname==='/info/receipts/bydate/')data={receipts:[...paid.keys()].map(id=>({id:String(Number(id)+200),payment_id:String(Number(id)+100),type:'sale',status:'success',sum_cashless:invoices.get(id).pay_amount}))};
    else if(u.pathname==='/info/receipts/byid/'){const id=u.searchParams.get('id'),invoiceId=String(Number(id)-200);data={id,payment_id:String(Number(invoiceId)+100),type:'sale',status:'success',sum_cashless:invoices.get(invoiceId).pay_amount,fop_receipt_key:'receipt_key'};}
    else throw Error('unexpected fixture path '+u.pathname);
    return new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
  };
  const client=paykeeperLearningLiveClient({terminal:env.PAYKEEPER_TERMINAL_URL,login:'fixture',password:'fixture',botUsername:'test_bot',fiscalProfile:env.PAYKEEPER_FISCAL_PROFILE},fetcher);
  const app=createLearningApplication(':memory:',{secret:'fixture',botId:1,username:'test_bot',now:()=>now,config:{environment:'paykeeper-live'},payment:{mode:'paykeeper-live',terminal:env.PAYKEEPER_TERMINAL_URL,method:'',client,fiscalProfile:env.PAYKEEPER_FISCAL_PROFILE}});
  try {
    app.store.createPromo({code:'AMD-FIXTURE',campaign:'fixture'});
    for(const id of [11,12]){await app.handle(id,'start');const offer=await app.handle(id,'buy');assert.match(offer.text,/3\s?999 ₽/);assert.match(offer.text,/2\s?999 ₽/);assert.doesNotMatch(offer.text,/тестов|демо/i);}
    await app.handle(11,'checkout');const a=app.store.pendingOrder(11);assert.equal(a.amount,399900);
    await app.handle(12,'promo');await app.handle(12,'input','AMD-FIXTURE');const b=app.store.pendingOrder(12);assert.equal(b.amount,299900);
    for(const [id,order,role] of [[11,a,'parent'],[12,b,'athlete']]){await app.handle(id,`buy-role:${order.id}:${role}`);const prompt=await app.handle(id,`provider-${role}:${order.id}`);assert.match(prompt.text,/email|телефон/i);await app.handle(id,'input',`${id}@example.test`);}
    await app.payments.reconcile();assert.equal(invoices.size,2);
    const rows=[...invoices.entries()];assert.deepEqual(rows.map(([,v])=>v.pay_amount),['3999.00','2999.00']);
    for(const [,v] of rows){assert.match(v.service_name,/PKC/);assert.ok(v.client_email);assert.equal('pstype' in v,false);}
    assert.notEqual(rows[0][1].orderid,rows[1][1].orderid);assert.notEqual(rows[0][1].clientid,rows[1][1].clientid);
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,0);
    const ready=await app.handle(11,`provider-parent:${a.id}`);assert.equal(ready.reply_markup.inline_keyboard.flat()[0].url,'https://merchant.example/bill/41');assert.doesNotMatch(ready.text,/тестов|демо/i);
    assert.throws(()=>app.payments.reserve(12,a.id,'parent'));
    paid.set('41',{status:'success',refund:'0.00',amount:'1.00'});await assert.rejects(app.payments.refresh(11,a.id));assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,0);
    for(const [id] of rows)paid.set(id,{status:'success',refund:'0.00'});
    now+=60_000;await app.payments.reconcile();await app.payments.reconcile();
    assert.equal(app.store.one('SELECT count(*) n FROM payments').n,2);assert.equal(app.family.access(11).order_id,a.id);assert.equal(app.family.access(12).order_id,b.id);
    assert.equal(app.store.one("SELECT count(*) n FROM learning_provider_invoices WHERE receipt_url IS NOT NULL").n,2);
    assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='payment-receipt'").n,2);
    const result=await app.handle(11,`provider-parent:${a.id}`);assert.ok(result.reply_markup.inline_keyboard.flat().some(x=>x.callback_data==='course'));
    assert.equal(calls.filter(x=>x.path==='/change/invoice/preview/').length,2);
    paid.set('41',{status:'refunded',refund:'50.00'});await app.payments.refresh(11,a.id);assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',a.id).status,'paid');
    paid.set('41',{status:'refunded',refund:'3999.00'});await app.payments.refresh(11,a.id);assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',a.id).status,'refunded');assert.equal(app.family.access(11),undefined);assert.ok(app.family.access(12));
    assert.equal(calls.some(x=>/refund|return/.test(x.path)),false);
  } finally {app.close();}
});

test('production recovers exact timely provider payment after local expiry without creating another invoice',async()=>{
  let now=1000000,issued,creates=0;const client={
    async createInvoice(value){issued=value;creates++;return {id:'42',url:'https://merchant.example/bill/42'};},
    async invoice(){return {id:'42',orderid:issued.ref,clientid:issued.client,pay_amount:'3999.00',paymentid:'55'};},
    async payment(){return {id:'55',orderid:issued.ref,clientid:issued.client,pay_amount:'3999.00',status:'success',refund_amount:'0.00'};},
    timelyPayment(){return true;}, async findInvoices(){return [];}
  };
  const app=createLearningApplication(':memory:',{secret:'fixture',botId:1,now:()=>now,config:{environment:'paykeeper-live'},payment:{mode:'paykeeper-live',terminal:env.PAYKEEPER_TERMINAL_URL,method:'',client,fiscalProfile:env.PAYKEEPER_FISCAL_PROFILE}});
  try {
    await app.handle(11,'start');await app.handle(11,'checkout');const order=app.store.pendingOrder(11);
    await app.handle(11,`buy-role:${order.id}:parent`);await app.handle(11,`provider-parent:${order.id}`);await app.handle(11,'input','owner@example.test');
    await app.payments.reconcile();now=order.expires_at+1;app.store.expire();await app.payments.reconcile();
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'paid');assert.equal(app.family.access(11).order_id,order.id);
    await app.payments.reconcile();assert.equal(app.store.one('SELECT count(*) n FROM payments').n,1);assert.equal(creates,1);
  } finally {app.close();}
});
