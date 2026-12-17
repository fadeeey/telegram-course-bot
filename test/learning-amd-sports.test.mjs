import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
const ctx={chatType:'private',chat:{id:99,type:'private'}};
const button=(page,prefix)=>page.reply_markup.inline_keyboard.flat().find(x=>x.callback_data?.startsWith(prefix)).callback_data;
test('owner creates independent unlimited AMD codes with per-code counts and refund protection',t=>{
 const app=createLearningApplication(':memory:',{secret:'amd-test',ownerIds:new Set([99])});t.after(()=>app.close());
 const h=(a,input)=>app.handle(99,a,input,ctx);h('admin');h('owner:amd-create');h('input','Зимняя команда');h('input','Группа спортсменов');h('owner:amd-unlimited');const confirm=h('input','30');const page=h(button(confirm,'owner:confirm:'));const code=/AMD-[A-F0-9]{20}/.exec(page.text)[0];
 const promo=app.store.one('SELECT * FROM promo_codes WHERE fixed_amount=299900');assert.equal(promo.unlimited,1);assert.equal(promo.description,'Группа спортсменов');
 for(const id of [1,2,3]){app.store.observe({id});const order=app.store.checkout(id,{code,buyerRole:'athlete'});assert.equal(order.amount,299900);app.store.pay(id,order.id);if(id===1)app.store.transitionOrder(app.store.one('SELECT * FROM orders WHERE id=?',order.id),'refunded');}
 assert.throws(()=>app.store.offer(1,code),{code:'invalid_promo'});
 const detail=h('owner:promo:'+promo.id);assert.match(detail.text,/Применений \(заказов\): 3/);assert.match(detail.text,/Подтверждённых оплат: 3/);assert.match(detail.text,/Возвратов: 1/);
 h('owner:amd-create');h('input','Зимняя команда');h('input','Второй код');h('input','1');const next=h('input','30');h(button(next,'owner:confirm:'));assert.equal(app.store.one('SELECT count(*) n FROM promo_codes WHERE fixed_amount=299900').n,2);
});
test('course tips are reachable without changing the existing setup reminder',t=>{
 const app=createLearningApplication(':memory:',{secret:'amd-test'});t.after(()=>app.close());app.store.observe({id:1});const order=app.store.checkout(1,{buyerRole:'athlete'});app.store.pay(1,order.id);
 const tips=app.handle(1,'course-tips');assert.match(tips.text,/Добавьте время тренировок/);assert.ok(tips.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='training'));assert.ok(tips.reply_markup.inline_keyboard.flat().some(b=>b.text.includes('Позже')));
 assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='training-setup'").n,0);
});

test('limited AMD reservations remain atomic and expired codes reject new applications',t=>{
 let now=100;const app=createLearningApplication(':memory:',{secret:'amd-test',now:()=>now});t.after(()=>app.close());
 const s=app.store;for(const id of [1,2])s.observe({id});s.createPromo({code:'AMD-LIMIT',campaign:'fixture',kind:'group',limit:1,expiresAt:200,fixedAmount:299900});
 const order=s.checkout(1,{code:'AMD-LIMIT',buyerRole:'athlete'});assert.throws(()=>s.checkout(2,{code:'AMD-LIMIT'}),{code:'promo_exhausted'});
 s.checkout(1,{cancel:order.id});assert.equal(s.checkout(2,{code:'AMD-LIMIT',buyerRole:'athlete'}).amount,299900);
 now=200;assert.throws(()=>s.offer(1,'AMD-LIMIT'),{code:'invalid_promo'});
});

test('AMD editing changes only the chosen field and protects reservations and confirmation',t=>{
 let now=1000000;const app=createLearningApplication(':memory:',{secret:'edit-test',now:()=>now,ownerIds:new Set([99])});t.after(()=>app.close());
 const s=app.store,h=(a,input)=>app.handle(99,a,input,ctx);const id=s.createPromo({code:'AMD-EDIT',campaign:'Старая',description:'Было',kind:'group',limit:5,expiresAt:now+99999999,fixedAmount:299900});
 for(const buyer of [1,2])s.observe({id:buyer});const first=s.checkout(1,{code:'AMD-EDIT',buyerRole:'athlete'});const orderBefore=s.one('SELECT * FROM orders WHERE id=?',first.id),promoBefore=s.one('SELECT * FROM promo_codes WHERE id=?',id);
 const detail=h('owner:promo:'+id);assert.match(detail.text,/Цена по коду: 2 999 ₽ · AMD Sports/);const start=h(button(detail,'owner:amd-edit:'));assert.match(start.text,/Название: Старая/);assert.match(start.text,/Что изменить/);
 h('owner:amd-field:description');const confirmation=h('input','Новое описание');assert.match(confirmation.text,/Описание: Новое описание/);const token=button(confirmation,'owner:confirm:');
 // A concurrent edit of a different field must survive this confirmation.
 s.run('UPDATE promo_codes SET campaign=? WHERE id=?','Параллельное название',id);assert.match(h(token).text,/обновлена/);assert.match(h(token).text,/устарело/);
 const updated=s.one('SELECT * FROM promo_codes WHERE id=?',id);assert.deepEqual({...updated},{...promoBefore,campaign:'Параллельное название',description:'Новое описание'});assert.deepEqual(s.one('SELECT * FROM orders WHERE id=?',first.id),orderBefore);
 h('owner:amd-edit:'+id);h('owner:amd-field:limit');const limitConfirm=h('input','1');const limitToken=button(limitConfirm,'owner:confirm:');const second=s.checkout(2,{code:'AMD-EDIT',buyerRole:'athlete'});assert.match(h(limitToken).text,/Лимит меньше/);assert.equal(s.one('SELECT use_limit FROM promo_codes WHERE id=?',id).use_limit,5);
 s.checkout(2,{cancel:second.id});assert.match(h(limitToken).text,/обновлена/);assert.equal(s.one('SELECT use_limit FROM promo_codes WHERE id=?',id).use_limit,1);
 h('owner:amd-edit:'+id);h('owner:amd-field:limit');const unlimited=h('owner:amd-edit-unlimited');assert.match(h(button(unlimited,'owner:confirm:')).text,/обновлена/);assert.equal(s.one('SELECT unlimited FROM promo_codes WHERE id=?',id).unlimited,1);
 h('owner:amd-edit:'+id);h('owner:amd-field:days');const pending=h('input','30');s.revokePromo(id);assert.match(h(button(pending,'owner:confirm:')).text,/недоступна/);assert.equal(s.one('SELECT revoked FROM promo_codes WHERE id=?',id).revoked,1);
 assert.match(app.handle(99,'owner:amd-edit:'+id,undefined,{chatType:'group'}).text,/личном чате/);
});
