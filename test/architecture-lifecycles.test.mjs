import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { machines } from '../src/architecture/contracts.mjs';

test('order and family transitions follow committed mutations without exposing codes', t => {
  let now=1000;
  const app=createLearningApplication(':memory:',{secret:'fixture',now:()=>now,username:'TestBot'});t.after(()=>app.close());
  for(const id of [1,2,3]) app.handle(id,'start');
  const order=app.store.checkout(1,{buyerRole:'parent'});app.store.pay(1,order.id);
  const invite=app.family.createInvite(1);const request=app.family.request(2,invite.token);
  const updated=app.family.reissue(2,request.id);
  const verified=app.family.verify(1,invite.id,updated.code);
  app.family.confirm(1,request.id,verified.version);
  const trace=app.store.all("SELECT data FROM events WHERE type='architecture_transition' ORDER BY rowid").map(row=>JSON.parse(row.data));
  assert.ok(trace.some(x=>x.transitionId==='purchase-payment'));
  assert.ok(trace.some(x=>x.transitionId==='family-request-reissue'));
  assert.ok(trace.some(x=>x.transitionId==='family-request-verify'));
  assert.ok(trace.some(x=>x.transitionId==='family-request-confirm'));
  assert.ok(trace.some(x=>x.transitionId==='family-invite-confirm'));
  assert.ok(!JSON.stringify(trace).includes(updated.code));
  assert.throws(()=>app.store.transitionOrder(app.store.one('SELECT * FROM orders WHERE id=?',order.id),'expired'),{code:'order_inactive'});
  const expiring=app.store.checkout(3,{buyerRole:'parent'});now=expiring.expires_at;app.store.expire();
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',expiring.id).status,'expired');
  assert.equal(machines.find(m=>m.id==='family').isLive({status:'open',expires_at:now,attempts:0},now),false);
});
