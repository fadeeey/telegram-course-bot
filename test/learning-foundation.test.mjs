import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLearningStore } from '../src/learning/store.mjs';
const setup = (options = {}) => { const store = openLearningStore(':memory:', { secret: 'test-key', ...options }); for (const id of [1,2,3]) store.observe({ id, name: `Account ${id}` }); return store; };
test('registration keeps first source and routes unknown payload to direct', () => {
 const s = setup(); s.observe({ id: 4, name: 'First' }, 'amd'); s.observe({ id: 4, name: 'Second' }, 'site'); s.observe({ id: 5 }, 'payment_secret');
 assert.equal(s.account(4).source, 'amd'); assert.equal(s.account(4).name, 'Second'); assert.equal(s.account(5).source, 'direct'); assert.equal(s.one("SELECT count(*) n FROM events WHERE type='registration' AND account_id=4").n, 1); s.close();
});
test('both prices, HMAC storage, immutable invoice and idempotent payment', () => {
 const s = setup(); const promoId = s.createPromo({code:'AMD-ONE',campaign:'team'}); const offer = s.offer(1,'amd-one'); assert.equal(offer.amount,299900); assert.equal(s.offer(2).amount,399900); assert.equal(s.one('SELECT * FROM promo_codes WHERE id=?',promoId).hash.includes('AMD'),false);
 const order = s.checkout(1,{ code:'AMD-ONE',snapshot:offer.snapshot,buyerRole:'parent' }); s.config.amdPrice = 123; s.revokePromo(promoId); assert.equal(s.checkout(1).amount,299900); const enrollment = s.pay(1,order.id); assert.deepEqual(s.pay(1,order.id),enrollment); assert.equal(s.one('SELECT count(*) n FROM participants').n,1); assert.equal(s.one("SELECT count(*) n FROM events WHERE type='payment'").n,1); s.close();
});
test('last use reservation rejects competitor and cancellation frees usage', () => {
 const s=setup(); s.createPromo({code:'LAST',campaign:'team'}); const first=s.checkout(1,{code:'LAST'}); assert.throws(()=>s.checkout(2,{code:'LAST'}),{code:'promo_exhausted'}); s.checkout(1,{cancel:first.id}); assert.equal(s.checkout(2,{code:'LAST'}).category,'amd'); s.close();
});
test('expiry boundary frees reserve and stale invoice cannot pay', () => {
 let time=100; const s=setup({now:()=>time,config:{orderTtlMs:100}}); s.createPromo({code:'TTL',campaign:'team'}); const order=s.checkout(1,{code:'TTL'}); time=200; assert.throws(()=>s.pay(1,order.id),{code:'order_inactive'}); assert.equal(s.checkout(2,{code:'TTL'}).amount,299900); s.close();
});
test('promo expiry, revocation, binding, rate limiting and stale snapshots', () => {
 let time=100; const s=setup({now:()=>time}); const id=s.createPromo({code:'EXP',campaign:'team',expiresAt:200,buyerId:1}); assert.throws(()=>s.offer(2,'EXP'),{code:'invalid_promo'}); const offer=s.offer(1,'EXP'); s.config.tariffVersion++; assert.throws(()=>s.checkout(1,{code:'EXP',snapshot:offer.snapshot}),{code:'stale_offer'}); time=200; assert.throws(()=>s.offer(1,'EXP'),{code:'invalid_promo'}); s.revokePromo(id); for(let i=0;i<5;i++)assert.throws(()=>s.offer(3,'wrong'),{code:'invalid_promo'}); assert.throws(()=>s.offer(3,'EXP'),{code:'promo_rate_limit'}); s.close();
});
test('restart preserves reservation/payment and independent connections contend for last use', () => {
 const dir=mkdtempSync(join(tmpdir(),'learning-test-')); const path=join(dir,'test.sqlite'); let s=openLearningStore(path,{secret:'test-key'}); s.observe({id:1});s.observe({id:2});s.createPromo({code:'ONE',campaign:'group'}); const other=openLearningStore(path,{secret:'test-key'}); const order=s.checkout(1,{code:'ONE',buyerRole:'parent'});assert.throws(()=>other.checkout(2,{code:'ONE'}),{code:'promo_exhausted'});other.close();s.close(); s=openLearningStore(path,{secret:'test-key'});const e=s.pay(1,order.id);s.close();s=openLearningStore(path,{secret:'test-key'});assert.equal(s.pay(1,order.id).id,e.id);assert.equal(s.one('SELECT count(*) n FROM enrollments').n,1);s.close();rmSync(dir,{recursive:true});
});
test('savepoints preserve outer transaction and reject async callback', () => {
 const s=setup();s.tx(()=>{s.observe({id:4});assert.throws(()=>s.tx(()=>{s.observe({id:5});throw new Error('rollback');}));assert.equal(s.account(5),undefined);});assert.ok(s.account(4));assert.throws(()=>s.tx(()=>Promise.resolve()),{code:'async_transaction'});s.close();
});
test('group code enforces shared limit and campaign on every payment', () => {
 const s=setup();s.createPromo({code:'TEAM',campaign:'amd-2026',kind:'group',limit:2});
 for(const id of [1,2]){const order=s.checkout(id,{code:'TEAM',buyerRole:'parent'});s.pay(id,order.id);}
 assert.throws(()=>s.checkout(3,{code:'TEAM'}),{code:'promo_exhausted'});assert.equal(s.one("SELECT count(*) n FROM orders WHERE status='paid' AND campaign='amd-2026'").n,2);s.close();
});
