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
  const app=createLearningApplication(':memory:',{secret:'fixture',username:bot,now:()=>now,legalDocuments,ownerIds:new Set([10,20,30,40,50]),adminIds:new Set([90]),media:new Map([['lesson-1',{}]])});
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
  },bot,new Blob(),new Map(),{courseFlow:app.handle,isFamilyNotice:app.isFamilyNotice,learning:true,release:true});
  async function send(id,text) {
    await telegram({update_id:++seq,message:{chat:chat(id),from:user(id),text}});
    return screens.get(id);
  }
  async function tap(id,data,m=screens.get(id)) {
    const callback_data=data??keyboard(m)[0].callback_data;
    await telegram({update_id:++seq,callback_query:{id:'id'+seq,from:user(id),message:m,data:callback_data}});
    return screens.get(id);
  }
  async function onboarding(id,view) {
    assert.match(view.text,/^Персональные данные/);
    const next=await tap(id,target(view,'legal-beta:decline:'));
    return next.text.startsWith('Как проходить курс') ? tap(id) : next;
  }
  async function deliver(error) {
    const sent=[];
    await app.outbox.tick(async(method,body)=>{
      if (error) throw error;
      const result={...body,chat:chat(body.chat_id),message_id:++message,has_protected_content:body.protect_content};
      sent.push({method,...result});
      screens.set(body.chat_id,result);
      return result;
    },app.prepareNotice);
    return sent;
  }
  async function inviteGuest(id=20,invite) {
    if (!invite) {
      await onboarding(10,await send(10,'/start'));
      invite=app.family.createInvite(10);
    }
    const prompt=await onboarding(id,await send(id,'/start child_'+invite.token));
    return {invite,prompt,pending:await tap(id)};
  }
  return {app,store,order,enrollment,send,tap,onboarding,docs,deliver,inviteGuest,advance:ms=>{now+=ms;}};
}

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

for (const role of ['parent','athlete']) test('Telegram: one private buyer decision connects a '+role+' purchase without a code',async t=>{
  const {app,store,order,enrollment,send,tap,onboarding,deliver}=setup(t,role);
  const source=store.one('SELECT * FROM orders WHERE id=?',order.id);
  store.run("INSERT OR REPLACE INTO block_progress(enrollment_id,block_id,watched_at,version) VALUES(?,?,?,1)",enrollment.id,'lesson-1',store.now());
  const progress=store.all('SELECT * FROM block_progress');
  await onboarding(10,await send(10,'/start'));
  const invitation=await tap(10,role==='parent'?'family-choose:invite':'family-new');
  const label=invitation.text.match(/Приглашение № [A-F0-9]{8}/)[0];
  const token=invitation.text.match(/child_([A-Za-z0-9_-]{32})/)[1];
  assert.doesNotMatch(JSON.stringify(invitation.reply_markup),/код|family-code/i);
  assert.doesNotMatch(JSON.stringify((await tap(10,'family')).reply_markup),/код|family-code/i);
  if(role==='athlete')store.observe({id:20});
  const first=await send(20,'/start child_'+token);
  assert.ok(!JSON.stringify(store.all('SELECT * FROM beta_steps')).includes(token));
  const consent=await onboarding(20,first);
  assert.match(consent.text,/Приглашение на курс/);
  assert.ok(consent.text.includes(label));
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE account_id=20 AND purpose='profile'").n,0);
  assert.ok(consent.text.includes('Покупатель — '+(role==='parent'?'родитель':'спортсмен')));
  assert.equal(consent.text.slice(consent.entities[0].offset,consent.entities[0].offset+consent.entities[0].length),'Подробнее');
  assert.match(consent.entities[0].url,/_consent$/);
  assert.deepEqual(keyboard(consent).map(b=>b.text),['Принять приглашение','Отклонить']);
  assert.doesNotMatch(consent.text,/Тестер 10|Telegram ID: 10|оферт|код/i);
  assert.equal(store.one('SELECT count(*) n FROM family_requests').n,0);
  const guest=await tap(20);
  assert.match(guest.text,/покупатель подтвердит/);
  assert.equal(store.account(20).name,null);
  assert.equal(app.family.access(20),undefined);
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE purpose='offer'").n,0);
  assert.match((await tap(20,target(consent,'legal-beta:confirm:'))).text,/устарело/);
  assert.equal((await send(20,'/start child_'+token)).text,guest.text);
  const row=store.one('SELECT * FROM family_requests');
  assert.equal(row.code_hash,'');
  assert.equal(row.verified_version,null);
  const job=store.one("SELECT * FROM outbox WHERE kind='family-review'");
  assert.deepEqual(JSON.parse(job.data),{request:row.id});
  assert.equal(app.prepareNotice({...job,recipient:30,data:JSON.parse(job.data)}),undefined);
  const sent=await deliver();
  assert.equal(sent.length,1);
  const review=sent[0];
  assert.equal(review.method,'sendMessage');
  assert.equal(review.chat_id,10);
  assert.equal(review.protect_content,true);
  assert.match(review.text,/Тестер 20.*Telegram ID: 20/);
  assert.ok(review.text.includes(label));
  assert.ok(review.text.includes('Роль: '+(role==='parent'?'спортсмен':'родитель')));
  assert.deepEqual(keyboard(review).map(b=>b.text),['Подтвердить','Отклонить']);
  assert.equal(store.one("SELECT count(*) n FROM beta_guest_names").n,0);
  const yes=target(review,'beta-family:yes:');
  assert.match((await tap(20,yes)).text,/недоступна/);
  assert.equal(app.family.access(20),undefined);
  const menu=await send(10,'/start');
  await tap(10,yes,menu);
  assert.equal(app.family.access(20),undefined);
  await tap(10,yes,review);
  assert.match((await tap(10,yes,review)).text,/недоступна/);
  assert.equal(app.family.access(20).id,enrollment.id);
  assert.equal(app.family.access(20).role,role==='parent'?'athlete':'parent');
  assert.match((await send(20,'/start child_'+token)).text,/уже подключён/);
  assert.deepEqual(store.one('SELECT * FROM orders WHERE id=?',order.id),source);
  assert.deepEqual(store.all('SELECT * FROM block_progress'),progress);
  for (const table of ['family_requests','family_links','orders','payments','enrollments'])assert.equal(store.one('SELECT count(*) n FROM '+table).n,1);
  assert.equal(store.one("SELECT count(*) n FROM beta_choices WHERE purpose='family'").n,2);
  assert.deepEqual(await deliver(),[]);
  app.family.repair(enrollment.id,{actorId:90});
  assert.equal(app.family.access(20),undefined);
  assert.equal(app.family.access(10).id,enrollment.id);
  assert.match((await send(20,'/start child_'+token)).text,/недоступно/);
});

test('decline, revised guest scope and expiration before acceptance leave no requests',async t=>{
  const {app,store,send,tap,onboarding,docs,advance,deliver}=setup(t);
  await onboarding(10,await send(10,'/start'));
  const invite=app.family.createInvite(10);
  const start='/start child_'+invite.token;
  const consent=await onboarding(20,await send(20,start));
  const stale=target(consent,'legal-beta:confirm:');
  assert.match((await tap(20,target(consent,'legal-beta:decline:'))).text,/не создана/);
  assert.match((await tap(20,stale)).text,/устарело/);
  assert.match((await send(20,start)).text,/Приглашение на курс/);
  docs.consent=docs.consent.replace('Прогресс','Уточнение');
  assert.match((await tap(20)).text,/Приглашение на курс/);
  advance(3600000);
  assert.match((await tap(20)).text,/устарело/);
  assert.match((await send(20,start)).text,/недоступно/);
  assert.equal(store.one('SELECT count(*) n FROM family_requests').n,0);
  assert.deepEqual(await deliver(),[]);
});

test('forwarded link: independent requests, one winner, capped volume, no access for other accounts',async t=>{
  const {app,store,inviteGuest,deliver,tap}=setup(t);
  const {invite}=await inviteGuest();
  await inviteGuest(30,invite);
  await inviteGuest(40,invite);
  assert.match((await inviteGuest(50,invite)).pending.text,/недоступно/);
  const alerts=await deliver();
  assert.equal(alerts.length,3);
  assert.ok(alerts.every(a=>a.chat_id===10));
  assert.match(alerts.find(a=>a.text.includes('Telegram ID: 40')).text,/Имя не указано/);
  const buttonFor=(id,key)=>{
    const notice=alerts.find(a=>a.text.includes('Telegram ID: '+id));
    return [target(notice,'beta-family:'+key+':'),notice];
  };
  assert.match((await tap(10,...buttonFor(20,'no'))).text,/отклонена/);
  assert.match((await tap(10,...buttonFor(20,'yes'))).text,/недоступна/);
  await tap(10,...buttonFor(30,'yes'));
  assert.match((await tap(10,...buttonFor(40,'yes'))).text,/недоступна/);
  assert.equal(app.family.access(20),undefined);
  assert.equal(app.family.access(40),undefined);
  assert.equal(app.family.access(30).buyer_id,10);
  assert.equal(store.one('SELECT count(*) n FROM family_links').n,1);
});

for (const when of ['before','after']) for (const reason of ['cancel','revoke','replace','expire','revision','other purchase','deleted']) {
  test(reason+' '+when+' delivery prevents linking and stale disclosure',async t=>{
    const {app,store,inviteGuest,deliver,tap,advance,docs,send}=setup(t);
    const {invite,pending}=await inviteGuest();
    const [alert]=when==='after'?await deliver():[];
    if (reason==='cancel') await tap(20,target(pending,'beta-family:cancel:'));
    if (reason==='revoke') {
      await send(10,'/start');
      const family=await tap(10,'family');
      assert.match((await tap(10,target(family,'family-withdraw:'))).text,/Ссылка отозвана/);
    }
    if (reason==='replace') app.family.createInvite(10);
    if (reason==='expire') advance(3600000);
    if (reason==='revision') docs.consent=docs.consent.replace('Прогресс','Изменённый объём');
    if (reason==='other purchase') store.checkout(20,{buyerRole:'athlete'});
    if (reason==='deleted') store.run('UPDATE accounts SET deleted_at=? WHERE id=20',store.now());
    if (alert) assert.match((await tap(10,target(alert,'beta-family:yes:'),alert)).text,/недоступна/);
    assert.deepEqual(await deliver(),[]);
    assert.equal(store.one('SELECT count(*) n FROM family_links').n,0);
  });
}

for (const [status,state] of [[429,'pending'],[403,'undeliverable'],[400,'failed'],[500,'uncertain']]) {
  test('delivery '+status+' never creates a link or repeats an ambiguous send',async t=>{
    const {store,inviteGuest,deliver,advance}=setup(t);
    await inviteGuest();
    await deliver({status,retryAfter:1});
    assert.equal(store.one("SELECT status FROM outbox WHERE kind='family-review'").status,state);
    advance(2000);
    assert.equal((await deliver()).length,status===429?1:0);
    assert.equal(store.one('SELECT count(*) n FROM family_links').n,0);
  });
}

test('switching links, stale withdrawal, legacy buttons and shared chats cannot approve another request',async t=>{
  const {app,store,send,tap,onboarding,deliver}=setup(t);
  await onboarding(10,await send(10,'/start'));
  const a=app.family.createInvite(10);
  const first=await onboarding(20,await send(20,'/start child_'+a.token));
  const b=app.family.createInvite(10);
  const next=await send(20,'/start child_'+b.token);
  assert.match(next.text,/^Приглашение на курс/);
  assert.match((await tap(20,target(first,'legal-beta:confirm:'))).text,/устарело/);
  await tap(20,target(next,'legal-beta:confirm:'));
  await tap(10,'family-withdraw:'+a.id);
  const row=store.one('SELECT * FROM family_requests');
  for(const action of ['family-code:'+b.id,'family-confirm:'+row.id+':1','family-reissue:'+row.id,'family-revoke'])
    assert.match((await tap(10,action)).text,/устарело/);
  const [notice]=await deliver();
  const yes=target(notice,'beta-family:yes:');
  app.handle(10,yes,undefined,{user:user(10),chatType:'group',chat:{id:-1,type:'group'}});
  assert.equal(app.family.access(20),undefined);
  await tap(10,yes);
  assert.equal(app.family.access(20).buyer_id,10);
});
