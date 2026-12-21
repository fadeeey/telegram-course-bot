import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { telegramDialog } from '../src/telegram.mjs';

const bot = 'MyCourseTestRoomBot';
const chat = id => ({id,type:'private'});
const user = id => id === 40 ? {id} : {id, first_name:'Тестер ' + id};
const keyboard = view => view.reply_markup.inline_keyboard.flat();
const target = (view, prefix) => keyboard(view).find(b=>b.callback_data.startsWith(prefix))?.callback_data;
function setup(t,role='parent') {
  let now=Date.now(), seq=0, message=0;
  const docs = {privacy:'Политика', offer:'Оферта', consent:'## 1. Профиль\nПрофиль\n## 2. Семья\nПрогресс\n## 3. Аналитика'};
  const legalDocuments=Object.assign(()=>({version:'1',status:'draft',documents:docs}),{draft:true});
  const app=createLearningApplication(':memory:',{secret:'fixture',username:bot,now:()=>now,legalDocuments,ownerIds:new Set([10,20,30,40]),adminIds:new Set([90]),media:new Map([['lesson-1',{}]])});
  t.after(()=>app.close());
  const {store}=app;
  store.observe({id:10});
  const order=store.checkout(10,{buyerRole:role});
  const enrollment=store.pay(10,order.id);
  const screens=new Map();
  const telegram=telegramDialog(async(method,body)=>{
    if (method==='sendMessage' || method==='editMessageText') {
      const result={...body,chat:chat(body.chat_id),message_id:body.message_id??++message,has_protected_content:true};
      screens.set(body.chat_id,result);
      return result;
    }
    return true;
  },bot,new Blob(),new Map(),{courseFlow:app.handle,learning:true,release:true});
  async function send(id,text) {
    await telegram({update_id:++seq,message:{chat:chat(id),from:user(id),text}});
    return screens.get(id);
  }
  async function tap(id,data) {
    const m=screens.get(id);
    const callback_data=data??keyboard(m)[0].callback_data;
    await telegram({update_id:++seq,callback_query:{id:'id'+seq,from:user(id),message:m,data:callback_data}});
    return screens.get(id);
  }
  async function onboarding(id,view) {
    assert.match(view.text,/^Персональные данные/);
    const next=await tap(id,target(view,'legal-beta:decline:'));
    return next.text.startsWith('Как проходить курс') ? tap(id) : next;
  }
  return {app,store,order,enrollment,send,tap,onboarding,docs,advance:ms=>{now+=ms;}};
}

for (const role of ['parent','athlete']) test('Telegram connects a '+role+' buyer to one consenting guest without changing purchase or progress',async t=>{
  const {app,store,order,enrollment,send,tap,onboarding}=setup(t,role);
  const source=store.one('SELECT * FROM orders WHERE id=?',order.id);
  store.run("INSERT OR REPLACE INTO block_progress(enrollment_id,block_id,watched_at,version) VALUES(?,?,?,1)",enrollment.id,'lesson-1',store.now());
  const progress=store.all('SELECT * FROM block_progress');
  await onboarding(10,await send(10,'/start'));
  const invitation=await tap(10,role==='parent'?'family-choose:invite':'family-new');
  const label=invitation.text.match(/Приглашение № [A-F0-9]{8}/)[0];
  const token=invitation.text.match(/child_([A-Za-z0-9_-]{32})/)[1];
  const inv={token,id:target(invitation,'family-code:').split(':')[1]};
  if(role==='athlete')store.observe({id:20});
  const first=await send(20,'/start child_'+inv.token);
  assert.ok(!JSON.stringify(store.all('SELECT * FROM beta_steps')).includes(inv.token));
  const consent=await onboarding(20,first);
  assert.match(consent.text,/Семейный доступ/);
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE account_id=20 AND purpose='profile'").n,0);
  assert.ok(consent.text.includes(label));
  assert.ok(consent.text.includes('Роль покупателя: '+(role==='parent'?'родитель':'спортсмен')));
  assert.ok(!consent.text.includes(token));
  assert.doesNotMatch(consent.text,/Тестер 10|Telegram ID: 10|оферт/);
  assert.equal(store.one('SELECT count(*) n FROM family_requests').n,0);
  const guest=await tap(20);
  assert.equal(store.account(20).name,null);
  assert.equal(app.family.access(20),undefined);
  const code=/код: (\d{6})/.exec(guest.text)[1];
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE purpose='offer'").n,0);
  const repeated=await send(20,'/start child_'+inv.token);
  assert.match(repeated.text,/Заявка уже открыта/);
  assert.ok((await tap(10,'family-code:'+inv.id)).text.includes(label));
  const review=await send(10,code);
  assert.match(review.text,/Тестер 20.*Telegram ID: 20/);
  assert.equal(store.one("SELECT count(*) n FROM beta_guest_names").n,0);
  assert.match(review.text,/Семейный доступ/);
  assert.ok(review.text.includes(label));
  assert.deepEqual(keyboard(review).map(b=>b.text),['Разрешаю доступ и подтверждаю связь','Не подключать']);
  assert.ok(review.entities.some(entity=>entity.url?.endsWith('_consent')));
  assert.equal(target(review,'family-confirm:'),undefined);
  assert.equal(app.family.access(20),undefined);
  await tap(10);
  assert.equal(app.family.access(20).id,enrollment.id);
  assert.equal(app.family.access(20).role,role==='parent'?'athlete':'parent');
  assert.match((await send(20,'/start child_'+inv.token)).text,/уже подключён/);
  assert.deepEqual(store.one('SELECT * FROM orders WHERE id=?',order.id),source);
  assert.deepEqual(store.all('SELECT * FROM block_progress'),progress);
  for (const table of ['family_requests','family_links','orders','payments','enrollments'])assert.equal(store.one('SELECT count(*) n FROM '+table).n,1);
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE purpose='family'").n,2);
  app.family.repair(enrollment.id,{actorId:90});
  assert.equal(app.family.access(20),undefined);
  assert.equal(app.family.access(10).id,enrollment.id);
  assert.match((await send(20,'/start child_'+inv.token)).text,/недействительны/);
});

test('refusal, changed scope and expired invitation never grant access or issue a code prematurely',async t=>{
  const {app,store,send,tap,onboarding,docs,advance}=setup(t);
  const invite=app.family.createInvite(10);
  const start='/start child_'+invite.token;
  const consent=await onboarding(20,await send(20,start));
  const stale=target(consent,'legal-beta:confirm:');
  assert.match((await tap(20,target(consent,'legal-beta:decline:'))).text,/не создана/);
  assert.match((await tap(20,stale)).text,/устарело/);
  const again=await send(20,start);
  assert.match(again.text,/Семейный доступ/);
  docs.consent=docs.consent.replace('Прогресс','Изменённый объём');
  assert.match((await tap(20)).text,/Семейный доступ/);
  assert.equal(store.one('SELECT count(*) n FROM family_requests').n,0);
  advance(3600000);
  assert.match((await tap(20)).text,/устарело/);
  assert.match((await send(20,start)).text,/недействительны/);
  assert.equal(store.one('SELECT count(*) n FROM family_links').n,0);
});

test('switching links invalidates the first prompt and a reissued code invalidates buyer approval',async t=>{
  const {app,store,send,tap,onboarding}=setup(t);
  await onboarding(10,await send(10,'/start'));
  store.observe({id:30});
  store.pay(30,store.checkout(30,{buyerRole:'parent'}).id);
  const a=app.family.createInvite(10),b=app.family.createInvite(30);
  const first=await onboarding(20,await send(20,'/start child_'+a.token));
  const next=await send(20,'/start child_'+b.token);
  assert.match(next.text,/^Семейный доступ/);
  assert.notEqual(first.text.match(/№ [A-F0-9]{8}/)[0],next.text.match(/№ [A-F0-9]{8}/)[0]);
  assert.match((await tap(20,target(first,'legal-beta:confirm:'))).text,/устарело/);
  const codeB=await tap(20,target(next,'legal-beta:confirm:'));
  assert.equal(store.one('SELECT invite_id FROM family_requests').invite_id,b.id);
  await tap(10,'family-code:'+a.id);
  assert.match((await send(10,/код: (\d{6})/.exec(codeB.text)[1])).text,/Неверный код/);
  const approval=await send(20,'/start child_'+a.token);
  assert.match(approval.text,/Семейный доступ/);
  const codeA=await tap(20);
  const buyer=await send(10,/код: (\d{6})/.exec(codeA.text)[1]);
  assert.match(buyer.text,/Семейный доступ/);
  const old=store.one('SELECT action FROM beta_steps WHERE account_id=10').action;
  assert.match((await tap(10,old)).text,/устарело/);
  assert.equal(app.family.access(20),undefined);
  await tap(20,target(codeA,'family-reissue:'));
  assert.match((await tap(10,target(buyer,'legal-beta:confirm:'))).text,/недействительны/);
  assert.equal(app.family.access(20),undefined);
});

test('declining optional profile leaves free video and paid course available, without saving a name',async t=>{
  const {app,store,send,onboarding}=setup(t);
  await onboarding(10,await send(10,'/start'));
  assert.equal(store.account(10).name,null);
  assert.ok(app.family.access(10));
  const intro=await onboarding(20,await send(20,'/start'));
  assert.match(intro.text,/Привет! Я Нина Соснина/);
  assert.doesNotMatch(intro.text,/Как тебя зовут|skip/);
  const home=await send(20,'/start');
  assert.doesNotMatch(home.text,/Привет! Я Нина Соснина|Персонализация профиля/);
  assert.deepEqual(keyboard(intro),keyboard(home));
  const rules=app.handle(20,'demo',undefined,{chatType:'private',chat:chat(20),user:user(20)});
  assert.match(rules.text,/^Как проходить курс/);
  const demo=app.handle(20,target(rules,'legal-beta:confirm:'),undefined,{chatType:'private',chat:chat(20),user:user(20)});
  assert.equal(demo.clip,'lesson-1');
  assert.equal(store.account(20).name,null);
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE purpose='offer'").n,0);
});

test('a replaced or revoked invitation and a stale guest scope cannot expose identities',async t=>{
  const {app,store,send,tap,onboarding,docs}=setup(t);
  await onboarding(10,await send(10,'/start'));
  const old=app.family.createInvite(10);
  await onboarding(20,await send(20,'/start child_'+old.token));
  const live=app.family.createInvite(10);
  assert.match((await tap(20)).text,/недействительны/);
  const family=await send(20,'/start child_'+live.token);
  assert.match(family.text,/Семейный доступ/);
  const guest=await tap(20);
  docs.consent=docs.consent.replace('Прогресс','Уточнение');
  await tap(10,'family-code:'+live.id);
  const result=await send(10,/код: (\d{6})/.exec(guest.text)[1]);
  assert.doesNotMatch(result.text,/Тестер 20|Telegram ID: 20/);
  assert.equal(store.one('SELECT verified_version FROM family_requests').verified_version,null);
  assert.equal(app.family.access(20),undefined);
});

test('one-hour invitation limits the code to its remaining lifetime and buyer can decline',async t=>{
  const {app,store,send,tap,onboarding,advance}=setup(t);
  await onboarding(10,await send(10,'/start'));
  const inv=app.family.createInvite(10);
  advance(59*60000);
  await onboarding(20,await send(20,'/start child_'+inv.token));
  const guest=await tap(20);
  assert.equal(store.one('SELECT expires_at FROM family_requests').expires_at,store.now()+60000);
  await tap(10,'family-code:'+inv.id);
  const buyer=await send(10,/код: (\d{6})/.exec(guest.text)[1]);
  assert.match((await tap(10,target(buyer,'legal-beta:decline:'))).text,/не создана/);
  advance(60000);
  assert.match((await tap(20,target(guest,'family-reissue:'))).text,/недействительны/);
  assert.equal(store.one('SELECT count(*) n FROM family_links').n,0);
});

for (const role of ['parent','athlete']) test('zero price requires a separate '+role+' activation after terms via Telegram',async t=>{
  const {app,store,send,tap,onboarding}=setup(t);
  await onboarding(20,await send(20,'/start'));
  store.createPromo({code:'ZERO',campaign:'fixture',kind:'group',limit:1,percent:100});
  const order=store.checkout(20,{code:'ZERO',buyerRole:role});
  const activate='activate-'+role+':'+order.id;
  const terms=await tap(20,activate);
  assert.match(terms.text,/Перед бесплатной активацией/);
  const card=await tap(20);
  assert.equal(target(card,'activate-'),activate);
  assert.equal(app.family.access(20),undefined);
  await tap(20,activate);
  await tap(20,activate);
  assert.equal(app.family.access(20).order_id,order.id);
  assert.equal(store.one('SELECT count(*) n FROM enrollments WHERE buyer_id=20').n,1);
  assert.equal(store.one('SELECT count(*) n FROM payments WHERE order_id=?',order.id).n,0);
});

test('Telegram shows an explicit fallback when the invited account has no display name',async t=>{
  const {app,send,tap,onboarding}=setup(t);
  await onboarding(10,await send(10,'/start'));
  const inv=app.family.createInvite(10);
  await onboarding(40,await send(40,'/start child_'+inv.token));
  const guest=await tap(40);
  await tap(10,'family-code:'+inv.id);
  const review=await send(10,/код: (\d{6})/.exec(guest.text)[1]);
  assert.match(review.text,/«Имя не указано» \(Telegram ID: 40\)/);
  assert.equal(app.family.access(40),undefined);
});
