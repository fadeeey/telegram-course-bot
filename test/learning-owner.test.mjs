import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { learningOwnerIds, learningNotificationSettings } from '../src/runtime/contract.mjs';
const ctx=id=>({chatType:'private',chat:{id,type:'private'}});
const buttons=p=>p.reply_markup.inline_keyboard.flat();
const cb=(p,prefix)=>buttons(p).find(x=>x.callback_data?.startsWith(prefix))?.callback_data;
function setup(t){const app=createLearningApplication(':memory:',{secret:'owner-test',ownerIds:new Set([99]),adminIds:new Set([98])});t.after(()=>app.close());return app;}
test('owner allowlist fails closed and owner actions require private context on every step',t=>{
  assert.deepEqual(learningNotificationSettings(undefined),{remindersEnabled:true,marketingEnabled:false});assert.deepEqual(learningNotificationSettings('0'),{remindersEnabled:false,marketingEnabled:false});assert.deepEqual(learningNotificationSettings('false'),{remindersEnabled:false,marketingEnabled:false});assert.deepEqual(learningNotificationSettings('1'),{remindersEnabled:true,marketingEnabled:true});
  assert.deepEqual([...learningOwnerIds('99, 123')],[99,123]);assert.equal(learningOwnerIds('99,invalid').size,0);assert.equal(learningOwnerIds('').size,0);
  const a=setup(t);assert.match(a.handle(98,'admin',undefined,ctx(98)).text,/только владельцу/);
  assert.match(a.handle(99,'admin',undefined,{chatType:'group'}).text,/личном чате/);
  assert.match(a.handle(99,'admin').text,/личном чате/);
  assert.match(a.handle(99,'admin',undefined,ctx(99)).text,/Панель владельца/);
  a.handle(99,'owner:grant',undefined,ctx(99));
  assert.match(a.handle(99,'input','123',{chatType:'group'}).text,/личном чате/);
  assert.equal(a.store.one("SELECT kind FROM learning_forms WHERE account_id=99").kind,'owner-grant-id');
  assert.match(a.handle(98,'owner:grant',undefined,ctx(98)).text,/только владельцу/);
});
test('grant and revoke require fresh owner confirmation, protect paid access',t=>{
  const a=setup(t),h=(id,act,input)=>a.handle(id,act,input,ctx(id));h(99,'admin');h(99,'owner:grant');h(99,'input','123');let p=h(99,'owner:role:athlete');const confirm=cb(p,'owner:confirm:');
  assert.match(h(98,confirm).text,/только владельцу/);assert.equal(a.family.access(123),undefined);
  assert.match(h(99,confirm).text,/выдан/);assert.ok(a.family.access(123));assert.match(h(99,confirm).text,/устарело/);
  h(99,'owner:revoke');p=h(99,'input','123');const revoke=cb(p,'owner:confirm:');assert.match(h(99,revoke).text,/отозван/);assert.equal(a.family.access(123),undefined);assert.match(h(99,revoke).text,/устарело/);
  a.store.observe({id:5});const o=a.store.checkout(5,{buyerRole:'athlete'});a.store.pay(5,o.id);h(99,'owner:revoke');p=h(99,'input','5');assert.match(h(99,cb(p,'owner:confirm:')).text,/не найдена/);assert.equal(a.store.one('SELECT status FROM orders WHERE id=?',o.id).status,'paid');
});
test('personal promo creation, list, revocation and previews have no delivery side effects',t=>{
  const a=setup(t),h=(act,input)=>a.handle(99,act,input,ctx(99));h('admin');h('owner:promo-create');h('owner:scope:personal');h('input','123');h('input','99');h('input','1');const p=h('input','30'),token=cb(p,'owner:confirm:');
  const result=h(token),code=/KURS-[A-F0-9]{20}/.exec(result.text)?.[0];assert.ok(code);assert.match(h(token).text,/устарело/);
  const promo=a.store.one('SELECT * FROM promo_codes');assert.equal(promo.buyer_id,123);assert.equal(promo.percent,99);assert.notEqual(promo.hash,code);assert.equal(JSON.stringify(a.store.all('SELECT * FROM learning_owner_audit')).includes(code),false);
  const list=h('owner:promos');const detail=h(cb(list,'owner:promo:'));const confirm=h(cb(detail,'owner:promo-revoke:'));assert.match(h(cb(confirm,'owner:confirm:')).text,/отозван/);assert.equal(a.store.one('SELECT revoked FROM promo_codes WHERE id=?',promo.id).revoked,1);
  const before=a.store.one('SELECT count(*) n FROM outbox').n;const events=a.store.one('SELECT count(*) n FROM events').n;const previews=h('owner:previews');const previewActions=buttons(previews).map(b=>b.callback_data);for(const kind of ['reply','grant-open','payment','payment-invoice','payment-receipt','block-open','training-setup','training','homework','habit','checkin','parent-report','parent-progress','marketing']) assert.ok(previewActions.includes('owner:preview:'+kind),kind);for(const b of buttons(previews).filter(x=>x.callback_data.startsWith('owner:preview:'))){const view=h(b.callback_data);assert.match(view.text,/Пример/);const noop=cb(view,'owner:noop');assert.ok(noop);h(noop);}assert.equal(a.store.one('SELECT count(*) n FROM outbox').n,before);assert.equal(a.store.one('SELECT count(*) n FROM events').n,events);
});

test('Telegram verifies sender identity for owner commands and callbacks',async t=>{
  const {telegramDialog,openNavigation}=await import('../src/telegram.mjs');const app=setup(t),navigation=openNavigation(':memory:',5);t.after(()=>navigation.close());
  let visible;const call=async(method,body)=>{if(method==='sendMessage'){visible={chat:{id:99,type:'private'},message_id:123,text:body.text,reply_markup:body.reply_markup};return visible;}if(method==='editMessageText'){visible={...visible,text:body.text,reply_markup:body.reply_markup};return visible;}return true;};
  const handle=telegramDialog(call,'FixtureBot',new Blob(),navigation,{courseFlow:app.handle,learning:true,release:true});
  await handle({message:{chat:{id:99,type:'private'},from:{id:98},text:'/admin'}});assert.match(visible.text,/личном чате/);
  await handle({message:{chat:{id:99,type:'private'},text:'/admin'}});assert.match(visible.text,/личном чате/);
  await handle({message:{chat:{id:99,type:'private'},from:{id:99},text:'/admin'}});assert.match(visible.text,/Панель владельца/);
  await handle({callback_query:{id:'q',from:{id:98},message:visible,data:'owner:grant'}});assert.equal(app.store.one('SELECT kind FROM learning_forms WHERE account_id=99'),undefined);
});

test('owner statistics separate paid and free access, format headings and navigate details',t=>{
  const a=setup(t),h=action=>a.handle(99,action,undefined,ctx(99));
  a.store.observe({id:5}); const order=a.store.checkout(5,{buyerRole:'athlete'}); a.store.pay(5,order.id);
  a.grants.grant(99,123,'athlete');
  const overview=h('owner:stats'); assert.match(overview.text,/Оплаченные заказы: 1/); assert.match(overview.text,/Ручные: 1/); assert.match(overview.text,/По промокоду: 0/);
  for(const entity of overview.entities) assert.ok(overview.text.slice(entity.offset,entity.offset+entity.length).length>0);
  assert.match(h(cb(overview,'owner:stats:funnel:')).text,/Уникальные аккаунты/);
  assert.match(h(cb(overview,'owner:stats:reasons:')).text,/данных нет/);
  assert.match(h('owner:home').text,/Панель владельца/); assert.equal(h('owner:home').entities,undefined);
  assert.match(a.handle(98,'owner:stats:funnel:0',undefined,ctx(98)).text,/только владельцу/);
});

test('statistics entities reach Telegram on send and edit and disappear on return',async t=>{
  const {telegramDialog,openNavigation}=await import('../src/telegram.mjs'); const app=setup(t),navigation=openNavigation(':memory:',5);t.after(()=>navigation.close());
  const requests=[]; let visible; const call=async(method,body)=>{requests.push({method,body});if(method==='sendMessage'){visible={chat:{id:99,type:'private'},message_id:123,text:body.text,reply_markup:body.reply_markup};return visible;}if(method==='editMessageText'){visible={...visible,text:body.text,reply_markup:body.reply_markup};return visible;}return true;};
  const flow=(id,action,input,context)=>app.handle(id,action==='start'?'owner:stats':action,input,context);
  const handle=telegramDialog(call,'FixtureBot',new Blob(),navigation,{courseFlow:flow,learning:true,release:true});
  await handle({message:{chat:{id:99,type:'private'},from:{id:99},text:'/start'}});
  let request=requests.find(x=>x.method==='sendMessage').body;
  assert.equal(request.text.slice(request.entities[0].offset,request.entities[0].offset+request.entities[0].length),'📊 Статистика за всё время');
  assert.match(request.text.slice(request.entities[1].offset,request.entities[1].offset+request.entities[1].length),/₽/);
  await handle({callback_query:{id:'q',from:{id:99},message:visible,data:'owner:stats:funnel:0'}});
  request=requests.filter(x=>x.method==='editMessageText').at(-1).body;assert.equal(request.text.slice(request.entities[0].offset,request.entities[0].offset+request.entities[0].length),'Воронка');
  await handle({callback_query:{id:'q2',from:{id:99},message:visible,data:'owner:home'}});
  request=requests.filter(x=>x.method==='editMessageText').at(-1).body; assert.match(request.text,/Панель владельца/); assert.equal(request.entities,undefined);
});

test('statistics use readable system labels and historical funnel wording',t=>{
  const a=setup(t),h=action=>a.handle(99,action,undefined,ctx(99));
  a.store.observe({id:41}); a.store.observe({id:42}); a.store.run("UPDATE accounts SET source='telegram' WHERE id=42");
  assert.match(h('owner:stats:source:0').text,/Прямой вход/); assert.match(h('owner:stats:source:0').text,/Telegram/);
  assert.match(h('owner:stats:funnel:0').text,/историческим событиям/);
});
