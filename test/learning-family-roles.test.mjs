import test from 'node:test';
import assert from 'node:assert/strict';
import {openLearningStore} from '../src/learning/store.mjs';
import {createFamily} from '../src/learning/family.mjs';
function fixture(t,role='athlete') {
  const s=openLearningStore(':memory:',{secret:'roles-test'}); t.after(()=>s.close());
  for(const id of [1,2,3,4]) s.observe({id,name:`User ${id}`});
  const o=s.checkout(1,{buyerRole:role}); const e=s.pay(1,o.id);
  const f=createFamily(s,{authorizeRepair:id=>id===99});return {s,f,e};
}
test('self buyer keeps athlete ownership while parent receives read-only role',t=>{
  const {s,f,e}=fixture(t); assert.equal(f.access(1).role,'athlete');assert.equal(f.access(1).reviewed,1);
  assert.match(f.handle({id:1,action:'family'}).text,/родителя/);
  const inv=f.createInvite(1), r=f.request(2,inv.token);
  assert.throws(()=>f.verify(2,inv.id,r.code));
  const v=f.verify(1,inv.id,r.code);assert.equal(v.role,'parent');assert.equal(v.account_id,2);
  assert.equal(f.verify(1,inv.id,r.code).invalid,true);
  assert.throws(()=>f.confirm(3,r.id,r.version));assert.throws(()=>f.confirm(1,r.id,r.version+1));
  assert.equal(f.confirm(1,r.id,r.version).role,'parent');
  assert.equal(f.access(1).role,'athlete');assert.equal(f.access(1).reviewed,1);
  assert.equal(s.one('SELECT athlete_id,parent_id FROM enrollments WHERE id=?',e.id).athlete_id,1);
  assert.equal(f.request(2,inv.token).accepted,true);assert.equal(f.confirm(1,r.id,r.version).role,'parent');
  assert.throws(()=>f.review(2));assert.throws(()=>f.createInvite(2));assert.throws(()=>f.createInvite(1));
  assert.equal(f.hasInviteHistory(2),true);
  assert.equal(f.repair(e.id,{actorId:99}).role,'athlete');assert.equal(f.access(2),undefined);
  assert.equal(s.one('SELECT athlete_id,parent_id FROM enrollments WHERE id=?',e.id).parent_id,null);
  assert.equal(f.access(1).athlete_id,1);assert.throws(()=>f.confirm(1,r.id,r.version));
  assert.ok(f.createInvite(1).token);
});
test('parent invitation rejects buyers, pending orders and existing family links',t=>{
  const {s,f}=fixture(t);const inv=f.createInvite(1);
  const o=s.checkout(3,{buyerRole:'parent'});s.pay(3,o.id);assert.throws(()=>f.request(3,inv.token));
  const r=f.request(2,inv.token);f.verify(1,inv.id,r.code);s.checkout(2);assert.throws(()=>f.confirm(1,r.id,r.version));
  const other=f.createInvite(3),a=f.request(4,other.token);f.verify(3,other.id,a.code);f.confirm(3,a.id,a.version);
  assert.throws(()=>f.request(4,inv.token));
});
test('parent buyer stays shared until athlete connects; role cannot be changed in callback',t=>{
  const {s,f}=fixture(t,'parent');assert.equal(f.access(1).role,'shared');
  const inv=f.createInvite(1),r=f.request(2,inv.token);assert.equal(f.verify(1,inv.id,r.code).role,'athlete');
  f.confirm(1,r.id,r.version);assert.equal(f.access(1).role,'parent');assert.equal(f.access(2).role,'athlete');
  assert.equal(s.one('SELECT role FROM family_links').role,'athlete');
});
test('family migration preserves legacy athlete links and request history',t=>{
  const {s,f,e}=fixture(t,'parent');const inv=f.createInvite(1),r=f.request(2,inv.token);
  f.verify(1,inv.id,r.code);f.confirm(1,r.id,r.version);f.review(2);
  s.db.exec(`ALTER TABLE family_links DROP COLUMN role;
    ALTER TABLE family_invites DROP COLUMN role;
    ALTER TABLE family_links RENAME COLUMN account_id TO athlete_id;
    ALTER TABLE family_requests RENAME COLUMN account_id TO athlete_id;
    DELETE FROM learning_migrations WHERE name='family-2';`);
  const restored=createFamily(s);
  assert.equal(restored.access(1).role,'parent');assert.equal(restored.access(2).role,'athlete');
  assert.equal(restored.access(2).reviewed,1);assert.equal(restored.hasInviteHistory(2),true);
  assert.equal(restored.confirm(1,r.id,r.version).id,e.id);
  assert.equal(s.one('SELECT role FROM family_invites').role,'athlete');
});
test('confirmation identifies target account and parent role without changing callback protocol',t=>{
  const {f}=fixture(t);const inv=f.createInvite(1),r=f.request(2,inv.token);
  const view=f.handle({id:1,action:'input',input:r.code,form:{kind:'family-code',inviteId:inv.id},clear:()=>{}});
  assert.match(view.text,/User 2/);assert.match(view.text,/Telegram ID: 2/);assert.match(view.text,/родитель/);
  assert.equal(view.reply_markup.inline_keyboard[0][0].callback_data,`family-confirm:${r.id}:${r.version}`);
  assert.throws(()=>f.handle({id:2,action:`family-code:${inv.id}`,begin:()=>assert.fail('foreign buyer')}));
});
