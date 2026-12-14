import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';

test('manual grants are audited, delivered, revoked and restored without financial records', async t => {
  const app = createLearningApplication(':memory:', { secret:'grant-test', username:'test_bot', ownerIds:new Set([99]) });
  t.after(() => app.close());
  const { store, family, grants, outbox } = app;
  assert.throws(() => grants.grant(98, 1));
  const member = grants.grant(99, 1);
  assert.equal(family.access(1).id, member.id);
  assert.equal(store.purchaseEligibility(1), 'owned');
  assert.throws(() => store.checkout(1));
  assert.throws(() => grants.grant(99, 1));
  assert.equal(store.one('SELECT status,amount,category FROM orders WHERE id=?', member.order_id).status, 'granted');
  assert.equal(store.one('SELECT count(*) n FROM payments').n, 0);
  assert.equal(store.one("SELECT count(*) n FROM learning_receipts WHERE kind='payment'").n, 0);
  const sent = [];
  await outbox.tick(async (method, data) => { sent.push({method, data}); return {message_id: 1}; }, app.prepareNotice);
  assert.equal(sent.length, 1);
  assert.match(sent[0].data.text, /Доступ к курсу открыт/);
  assert.equal(sent[0].data.chat_id, 1);
  store.run("UPDATE participants SET name='Прогресс' WHERE enrollment_id=?", member.id);
  assert.throws(() => grants.revoke(98, 1));
  grants.revoke(99, 1);
  assert.equal(family.access(1), undefined);
  assert.equal(family.activeEnrollment(member.id), undefined);
  assert.throws(() => grants.revoke(99, 1));
  const restored = grants.grant(99, 1);
  assert.equal(restored.id, member.id);
  assert.equal(store.one('SELECT name FROM participants WHERE enrollment_id=?', member.id).name, 'Прогресс');
  assert.deepEqual(store.all('SELECT operation,actor_id,target_id FROM learning_grant_audit ORDER BY rowid').map(x => ({...x})), [
    {operation:'grant',actor_id:99,target_id:1}, {operation:'revoke',actor_id:99,target_id:1}, {operation:'grant',actor_id:99,target_id:1},
  ]);
  assert.equal(store.one('SELECT count(*) n FROM payments').n, 0);
});

test('manual revocation cannot affect a paid purchase and stale notices do not reopen access', async t => {
  const app = createLearningApplication(':memory:', {secret:'grant-test',ownerIds:new Set([99])});
  t.after(() => app.close());
  app.store.observe({id: 2});
  const order = app.store.checkout(2,{buyerRole:'athlete'});
  const paid = app.store.pay(2,order.id);
  assert.throws(() => app.grants.grant(99,2));
  assert.throws(() => app.grants.revoke(99,2));
  assert.equal(app.family.access(2).id,paid.id);
  app.grants.grant(99,3);
  app.grants.revoke(99,3);
  app.grants.grant(99,3);
  const sent=[];
  await app.outbox.tick(async (_,data) => {sent.push(data); return {message_id:1};},app.prepareNotice);
  assert.equal(sent.length,1);
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='grant-open' AND status='cancelled'").n,1);
  assert.equal(app.store.one("SELECT status FROM orders WHERE id=?",order.id).status,'paid');
});

test('grant revocation detaches family and restored grant does not affect a separate purchase', t => {
  const app = createLearningApplication(':memory:', {secret:'grant-test',ownerIds:new Set([99])});
  t.after(() => app.close());
  const e=app.grants.grant(99,10,'parent');
  app.store.observe({id:11});
  const inv=app.family.createInvite(10), request=app.family.request(11,inv.token);
  app.family.verify(10,inv.id,request.code);
  app.family.confirm(10,request.id,request.version);
  assert.equal(app.family.access(11).id,e.id);
  app.grants.revoke(99,10);
  assert.equal(app.family.access(10),undefined);
  assert.equal(app.family.access(11),undefined);
  const order=app.store.checkout(11,{buyerRole:'athlete'});
  app.store.pay(11,order.id);
  assert.equal(app.store.one('SELECT 1 FROM family_links WHERE enrollment_id=?',e.id),undefined);
  assert.equal(app.grants.grant(99,10,'parent').id,e.id);
  assert.equal(app.family.access(11).order_id,order.id);
  assert.equal(app.store.one('SELECT athlete_id FROM enrollments WHERE id=?',e.id).athlete_id,null);
  assert.equal(app.store.one('SELECT status FROM orders WHERE id=?',e.order_id).status,'granted');
});

test('manual grant is blocked while a previous provider invoice is unresolved',t=>{
  let now=1000;
  const app=createLearningApplication(':memory:',{secret:'grant-test',ownerIds:new Set([99]),now:()=>now,config:{orderTtlMs:100},payment:{mode:'paykeeper-live',method:'',terminal:'https://merchant.example',client:{},fiscalProfile:'service_full_no_vat'}});t.after(()=>app.close());
  app.store.observe({id:1});const order=app.store.checkout(1,{buyerRole:'athlete'}),invoice=app.payments.reserve(1,order.id,'athlete');
  app.store.run('UPDATE learning_provider_invoices SET issue_attempted=1 WHERE ref=?',invoice.ref);now=1100;app.store.expire();
  assert.throws(()=>app.grants.grant(99,1),/уточняется/);assert.equal(app.family.access(1),undefined);
});
