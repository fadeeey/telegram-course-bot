import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { openLearningStore } from '../src/learning/store.mjs';
import { createOutbox } from '../src/learning/outbox.mjs';
import { telegramDialog } from '../src/telegram.mjs';

test('mock payment and notification enqueue are atomic and idempotent', () => {
  const app = createLearningApplication(':memory:', { secret:'fixture', username:'FixtureBot' });
  try {
    app.handle(1,'start'); app.handle(1,'checkout');
    const order=app.store.pendingOrder(1); app.handle(1,'buy-role:'+order.id+':parent');
    app.store.db.exec("CREATE TRIGGER reject_payment_notice BEFORE INSERT ON outbox WHEN NEW.kind='payment' BEGIN SELECT RAISE(ABORT,'queue failed'); END");
    assert.throws(()=>app.handle(1,'pay-parent:'+order.id));
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',order.id).status,'pending');
    assert.equal(app.store.one('SELECT count(*) n FROM enrollments').n,0);
    app.store.db.exec('DROP TRIGGER reject_payment_notice');
    app.handle(1,'pay-parent:'+order.id); app.handle(1,'pay-parent:'+order.id);
    assert.equal(app.store.one('SELECT count(*) n FROM outbox WHERE key=?','payment-open:'+order.id).n,1);
  } finally {app.close();}
});

test('temporary cleanup only removes newly registered messages for same recipient and keeps sent state', async () => {
  const store=openLearningStore(':memory:',{secret:'fixture'}), outbox=createOutbox(store);
  try {
    const calls=[]; let message=10;
    const call=async(method,body)=>{calls.push({method,body}); if(method==='sendMessage')return {message_id:++message};};
    for (const [key,recipient,kind] of [['old',1,'reply'],['a',1,'training'],['b',2,'checkin'],['c',1,'payment'],['d',1,'homework']]) {
      outbox.enqueue({key,recipient,kind}); await outbox.tick(call,()=>({text:key}));
    }
    assert.deepEqual(calls.filter(c=>c.method==='deleteMessage').map(c=>[c.body.chat_id,c.body.message_id]),[[1,12]]);
    assert.equal(store.one("SELECT status FROM outbox WHERE key='a'").status,'sent');
    assert.equal(store.one('SELECT count(*) n FROM outbox_temporary_history WHERE retired_at IS NULL').n,2);
    await outbox.retireTemporary(async()=>{throw Error('offline');},1);
    assert.equal(store.one("SELECT status FROM outbox WHERE key='d'").status,'sent');
  } finally {store.close();}
});

test('deep links use guarded actions and reject malformed identifiers', async () => {
  const actions=[]; let id=0;
  const handle=telegramDialog(async(method)=>method==='sendMessage'?{message_id:++id}:undefined,'FixtureBot',new Blob(),new Map(),{
    learning:true, courseFlow:async(_id,action)=>{actions.push(action);return {text:'ok'};}
  });
  const send=(text,update_id)=>handle({update_id,message:{chat:{id:1,type:'private'},from:{id:1},text}});
  await send('/start go_training',4);
  await send('/start go_block_lesson-2',1);
  await send('/start go_ticket_12345678-1234-1234-1234-123456789abc',2);
  await send('/start go_block_'+ 'a'.repeat(56),3);
  assert.deepEqual(actions,['training','deep-block:lesson-2','support-ticket:12345678-1234-1234-1234-123456789abc','start']);
});

test('worker sends durable payment notice only while buyer retains paid access', async () => {
  for (const revoke of [false,true]) {
    const app=createLearningApplication(':memory:',{secret:'fixture',username:'FixtureBot',enabled:false});
    try {
      app.handle(1,'start'); app.handle(1,'checkout'); const order=app.store.pendingOrder(1);
      app.handle(1,'buy-role:'+order.id+':parent'); app.handle(1,'pay-parent:'+order.id);
      if(revoke) app.store.run("UPDATE orders SET status='refunded' WHERE id=?",order.id);
      const messages=[]; const stop=app.startWorker(async(method,body)=>{if(method==='sendMessage')messages.push(body);return {message_id:8};}); await stop();
      assert.equal(messages.length,revoke?0:1);
      if(!revoke){assert.match(messages[0].text,/^✅ Оплата прошла успешно!/);assert.match(messages[0].reply_markup.inline_keyboard[0][0].url,/\?start=go_course$/);}
    } finally {app.close();}
  }
});

test('hashed block link resolves only within current enrollment and uses block access checks', async () => {
  const {createHash}=await import('node:crypto');
  const {learningConfig}=await import('../src/learning/config.mjs');
  const id='блок-1';
  const lessons=learningConfig.lessons.map((lesson,index)=>index?lesson:{...lesson,id});
  const app=createLearningApplication(':memory:',{secret:'fixture',username:'FixtureBot',config:{lessons}});
  try {
    app.handle(1,'start'); app.handle(1,'checkout'); const order=app.store.pendingOrder(1);
    app.handle(1,'buy-role:'+order.id+':athlete'); app.handle(1,'pay-athlete:'+order.id);
    const token='h_'+createHash('sha256').update(id).digest('hex').slice(0,32);
    assert.match(app.handle(1,'deep-block:'+token).text,/Блок 1/);
    assert.ok(!app.handle(2,'deep-block:'+token).reply_markup.inline_keyboard.flat().some(b=>b.callback_data?.startsWith('video:')));
  } finally {app.close();}
});
