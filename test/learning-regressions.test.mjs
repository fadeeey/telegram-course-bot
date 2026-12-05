import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLearningApplication} from '../src/learning/app.mjs';
import {learningLessons} from '../src/learning/config.mjs';
import {releaseMedia} from '../src/release-media.mjs';

const opts={secret:'fixture',username:'LocalBot',media:releaseMedia(undefined,true),adminIds:new Set([99])};
test('revoked pending invitation permits purchase; active family still blocks; stale confirmation rechecks', t=>{
  const app=createLearningApplication(':memory:',opts);t.after(()=>app.close());
  app.handle(1,'start'); const o=app.store.checkout(1,{buyerRole:'parent'});app.store.pay(1,o.id);
  const inv=app.family.createInvite(1);app.handle(2,'start');const req=app.family.request(2,inv.token);
  const verified=app.family.verify(1,inv.id,req.code);
  app.handle(1,'family-revoke');
  assert.equal(app.store.purchaseEligibility(2),'available');
  assert.match(app.handle(2,'buy').text,/промокод/);
  assert.throws(()=>app.family.confirm(1,req.id,verified.version));
  const inv2=app.family.createInvite(1);const req2=app.family.request(2,inv2.token);const v2=app.family.verify(1,inv2.id,req2.code);
  app.family.confirm(1,req2.id,v2.version);
  assert.equal(app.store.purchaseEligibility(2),'family');
  assert.throws(()=>app.store.checkout(2),{code:'athlete_already_joined'});
  assert.match(app.handle(2,'receipts').text,/привязка была подтверждена/);
});
test('persisted catalog is immutable per version and retained by existing enrollment', t=>{
  const dir=mkdtempSync(join(tmpdir(),'catalog-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'db');
  let app=createLearningApplication(path,opts);app.handle(1,'start');const o=app.store.checkout(1,{buyerRole:'athlete'});const e=app.store.pay(1,o.id);app.close();
  const changed=learningLessons.map(l=>({...l}));changed[0].habit='Новая практика';
  assert.throws(()=>createLearningApplication(path,{...opts,config:{lessons:changed}}),{code:'catalog_version_conflict'});
  app=createLearningApplication(path,{...opts,config:{lessons:changed,catalogVersion:2}});t.after(()=>app.close());
  assert.equal(app.store.curriculum(e.id).lessons[0].habit,learningLessons[0].habit);
  assert.match(app.handle(1,'receipts').text,/оплата была подтверждена/i);
});
test('uncertain reconciliation requires orders permission and logs decision', async t=>{
  const app=createLearningApplication(':memory:',opts);t.after(()=>app.close());app.handle(1,'start');app.handle(99,'start');
  app.outbox.enqueue({key:'x',recipient:1,kind:'payment'});
  await app.outbox.tick(async()=>{throw new Error('network')},()=>({text:'test'}));
  assert.throws(()=>app.outbox.reconcile(1,'x','retry'));
  app.outbox.reconcile(99,'x','retry');
  assert.equal(app.store.one('SELECT status FROM outbox WHERE key=?','x').status,'pending');
  assert.equal(app.store.one('SELECT decision FROM outbox_reconciliation WHERE key=?','x').decision,'retry');
  assert.throws(()=>app.outbox.reconcile(99,'x','retry'));
});
