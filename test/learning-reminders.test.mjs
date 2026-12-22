import { legalDocuments, grantSummary } from './helpers/progress-sharing.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import { openLearningStore } from "../src/learning/store.mjs";
import { createFamily } from "../src/learning/family.mjs";
import { createProfiles } from "../src/learning/profile.mjs";
import { createBlocks } from "../src/learning/blocks.mjs";
import { createOutbox } from "../src/learning/outbox.mjs";
import { createReminders } from "../src/learning/reminders.mjs";
import { createLearningApplication } from "../src/learning/app.mjs";
import { day } from "../src/learning/time.mjs";

function setup(t) {
  let now = Date.parse("2026-12-01T15:05:00Z");
  const store = openLearningStore(":memory:", { secret: "fixture", now: () => now });
  t.after(() => store.close());
  const outbox = createOutbox(store);
  const family = createFamily(store, { legalDocuments, username: "FixtureBot" });
  const profiles = createProfiles(store, family.access);
  const media = new Map(store.config.lessons.map(({ clip }) => [clip, {}]));
  const blocks = createBlocks(store, { access: family.access, media, profile: profiles.profile, enqueue: outbox.enqueue });
  const reminders = createReminders(store, { family, profiles, blocks, outbox, username: "FixtureBot", enabled: true });
  for (const id of [1, 2, 3]) store.observe({ id });
  const member = store.pay(1, store.checkout(1, { buyerRole: "parent" }).id);
  blocks.open(1, "lesson-1");
  blocks.watch(1, "lesson-1");
  const sent = [];
  const send = () => outbox.tick(async (_action, fields) => { sent.push(fields); return { message_id: sent.length }; }, reminders.preparation);
  return { store, family, profiles, blocks, outbox, reminders, member, sent, send, advance: (delta) => { now += delta; } };
}

test('daily habit sends only for the current occurrence and respects checks and caps', async t => {
  const {store,reminders,sent,send,advance}=setup(t);
  const h=reminders.putHabit(1,'lesson-1','daily');
  reminders.mark(1,h.id,'done'); reminders.plan(); await send(); assert.equal(sent.length,0);
  advance(day-5*60_000); reminders.plan(); await send();
  assert.equal(sent.length,1); assert.match(sent[0].text,/Выбрать одну посильную задачу/);
  reminders.plan(); await send(); assert.equal(sent.length,1);
  advance(day); reminders.plan(); await send(); assert.equal(sent.length,2);
  assert.equal(store.one("SELECT count(*) n FROM habit_checks").n,1);
});

test("открытие блока переадресуется спортсмену, коммерческая серия прекращается с покупкой", async (t) => {
  const { store, reminders, family, blocks, sent, send, advance } = setup(t);
  blocks.homework(1, "lesson-1", "done");
  blocks.finish(1, "lesson-1");
  const invite = family.createInvite(1);
  const request = family.request(2, invite.token);
  const verified = family.verify(1, invite.id, request.code);
  family.confirm(1, verified.id, verified.version);
  store.run("UPDATE accounts SET audience='adult',marketing=1 WHERE id=3");
  reminders.plan();
  store.pay(3, store.checkout(3, { buyerRole: "parent" }).id);
  advance(7 * day);
  await send();
  assert.deepEqual(sent.map(({ chat_id }) => chat_id), [2]);
  assert.match(sent[0].text, /Блок 2/);
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].text,'▶️ Открыть блок');
});

test('existing habit choices remain active and stale jobs cannot send', t => {
  const {store,reminders,family,profiles,blocks,outbox}=setup(t);
  const h=reminders.putHabit(1,'lesson-1','daily');
  store.run("DELETE FROM learning_migrations WHERE name IN ('habits-explicit-restart-1','habits-preserve-active-1')");
  const restarted=createReminders(store,{family,profiles,blocks,outbox,enabled:true});
  assert.equal(store.one('SELECT state FROM habits WHERE id=?',h.id).state,'active');
  assert.equal(restarted.preparation({kind:'habit',recipient:1,data:{enrollment_id:h.enrollment_id,profile_version:1,habit:h.id}}),undefined);
  assert.match(restarted.handle({id:1,action:'habits'}).text,/привычки/i);
  assert.equal(restarted.putHabit(1,'lesson-1','daily').state,'active');
});

test('настройки ведут к обращению аккаунта и безопасному экрану подключённого родителя', (t)=>{const {store,family,reminders}=setup(t);const order=store.checkout(3,{buyerRole:'athlete'});store.pay(3,order.id);const invite=family.createInvite(3),request=family.request(2,invite.token);family.verify(3,invite.id,request.code);family.confirm(3,request.id,request.version);const settings=reminders.handle({id:2,action:'settings'}),buttons=settings.reply_markup.inline_keyboard.flat();assert.ok(buttons.some(b=>b.callback_data==='account-name'));assert.ok(buttons.some(b=>b.callback_data==='family'));const view=family.handle({id:2,action:'family'});assert.match(view.text,/подключены как родитель/);assert.ok(!view.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='family-new'));assert.throws(()=>family.createInvite(2));});

test('возврат и повторная покупка не отправляют старое открытие блока повторно', async (t) => {
  const { store, blocks, member: old, sent, send, advance } = setup(t);
  blocks.homework(1, 'lesson-1', 'done');
  blocks.finish(1, 'lesson-1');
  const oldKey = `block-open:${old.id}:lesson-2`;
  store.run("UPDATE orders SET status='refunded' WHERE id=?", old.order_id);
  const next = store.pay(1, store.checkout(1, { buyerRole:'athlete' }).id);
  blocks.open(1, 'lesson-1'); blocks.watch(1, 'lesson-1');
  blocks.homework(1, 'lesson-1', 'done'); blocks.finish(1, 'lesson-1');
  const newKey = `block-open:${next.id}:lesson-2`;
  assert.notEqual(old.id, next.id);
  advance(7 * day);
  await send(); await send();
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?',oldKey).status, 'cancelled');
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?',newKey).status, 'sent');
  assert.deepEqual(sent.map(message => message.chat_id), [1]);
  assert.match(sent[0].text, /Блок 2\. Волнение перед стартом\n\nНовый блок доступен к просмотру!/);
});

test('homework reminder waits 72 hours then sends once across profile changes and replanning', async t => {
  const {store,reminders,profiles,member,sent,send,advance}=setup(t);
  reminders.setPreferences(1,{enabled:1});advance(3*day-1);reminders.plan();await send();assert.equal(sent.length,0);
  advance(1);reminders.plan();const job=store.one("SELECT * FROM outbox WHERE kind='homework'");assert.ok(job);assert.equal(job.due_at,Date.parse('2026-12-05T15:00:00Z'));
  profiles.saveField(1,'preferred','Саша');profiles.saveField(1,'zone','+03:00');
  advance(day-5*60_000);reminders.plan();await send();assert.equal(sent.length,1);assert.match(sent[0].text,/задание/);
  advance(day);reminders.plan();await send();assert.equal(sent.length,1);assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='homework'").n,1);
  assert.equal(JSON.parse(job.data).enrollment_id,member.id);
});

test('legacy sent or uncertain homework suppresses duplicates while pending legacy is invalidated', async t => {
  for(const status of ['sent','uncertain','pending']){
    const {store,reminders,member,sent,send,advance}=setup(t);reminders.setPreferences(1,{enabled:1});
    const key='homework:old:'+status;store.run("INSERT INTO outbox(key,recipient,kind,priority,due_at,data,status) VALUES(?,1,'homework',3,?,?,?)",key,store.now(),JSON.stringify({enrollment_id:member.id,block:'lesson-1',profile_version:1}),status);
    advance(3*day);reminders.plan();await send();
    if(status==='pending'){
      assert.equal(store.one('SELECT status FROM outbox WHERE key=?',key).status,'cancelled');
      advance(day-5*60_000);await send();assert.equal(sent.length,1);
    }else{
      assert.equal(store.one('SELECT status FROM outbox WHERE key=?',key).status,status);
      assert.equal(store.one("SELECT count(*) n FROM outbox WHERE key LIKE 'homework-once:%'").n,0);assert.equal(sent.length,0);
    }
  }
});

test('unfinished homework respects explicit opt-out, completion, quiet hours and daily cap', async t => {
  const {store,reminders,blocks,sent,send,advance}=setup(t);
  reminders.setPreferences(1,{enabled:0});advance(3*day);reminders.plan();assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='homework'").n,0);
  reminders.setPreferences(1,{enabled:1,quiet_start:17*60,quiet_end:9*60});reminders.plan();
  advance(day-5*60_000);await send();assert.equal(sent.length,0);
  let job=store.one("SELECT * FROM outbox WHERE kind='homework'");assert.equal(job.status,'pending');
  advance(job.due_at-store.now());await send();assert.equal(sent.length,1);
  advance(day);reminders.plan();await send();assert.equal(sent.length,1);
  blocks.homework(1,'lesson-1','done');reminders.plan();await send();assert.equal(sent.length,1);
});

test('training follow-up uses end plus one hour and excludes earlier reminder', async t => {
  const {store,reminders,profiles,member,sent,send,advance}=setup(t);
  store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
  reminders.setPreferences(1,{enabled:1});profiles.saveSlot(1,{weekday:4,start:18*60,end:19*60});
  advance(day-65*60_000);reminders.plan();
  const jobs=store.all("SELECT * FROM outbox WHERE kind='training'");assert.equal(jobs.length,1);
  assert.equal(JSON.parse(jobs[0].data).phase,'after');assert.equal(jobs[0].due_at,Date.parse('2026-12-03T17:00:00Z'));
  advance(jobs[0].due_at-store.now()-1);await send();assert.equal(sent.length,0);advance(1);await send();assert.equal(sent.length,1);assert.match(sent[0].text,/Как прошла тренировка/);
  assert.equal(profiles.slots(member.id).length,1);
});

test('unknown training end keeps before prompt and homework avoids same training day', async t => {
  const {store,reminders,profiles,sent,send,advance}=setup(t);
  store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");reminders.setPreferences(1,{enabled:1});
  profiles.saveSlot(1,{weekday:6,start:19*60,end:null});
  advance(3*day);reminders.plan();const task=store.one("SELECT * FROM outbox WHERE kind='homework'");assert.ok(task);
  advance(day-5*60_000);reminders.plan();await send();assert.equal(sent.length,0);
  const delayed=store.one('SELECT due_at FROM outbox WHERE key=?',task.key);assert.equal(delayed.due_at,Date.parse('2026-12-06T15:00:00Z'));
  const training=store.one("SELECT * FROM outbox WHERE kind='training' AND data LIKE '%before%'");assert.ok(training);
  advance(training.due_at-store.now());await send();assert.equal(sent.length,1);assert.match(sent[0].text,/ближайшей тренировке/);
});

test('legacy after-training pending is cancelled; sent or uncertain occurrence is never repeated', async t => {
  for(const status of ['pending','sent','uncertain']) {
    const {store,reminders,profiles,member,sent,send,advance}=setup(t);
    store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
    reminders.setPreferences(1,{enabled:1});const slot=profiles.saveSlot(1,{weekday:4,start:18*60,end:19*60});
    const key=`training:${member.id}:1:1:lesson-1:after:2026-12-03:${slot.id}`;
    store.run("INSERT INTO outbox(key,recipient,kind,priority,due_at,expires_at,data,status) VALUES(?,1,'training',3,?,?,?,?)",key,Date.parse('2026-12-03T16:20:00Z'),Date.parse('2026-12-03T20:45:00Z'),JSON.stringify({enrollment_id:member.id,block:'lesson-1',phase:'after',profile_version:profiles.profile(member.id).version}),status);
    advance(day);reminders.plan();advance(Date.parse('2026-12-03T16:20:00Z')-store.now());await send();
    if(status==='pending') {
      assert.equal(store.one('SELECT status FROM outbox WHERE key=?',key).status,'cancelled');
      assert.equal(sent.length,0);advance(40*60_000);await send();assert.equal(sent.length,1);
    } else {
      assert.equal(store.one('SELECT status FROM outbox WHERE key=?',key).status,status);
      assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='training'").n,1);assert.equal(sent.length,0);
    }
  }
});

test('homework reminder stays single after reopening store and remains cancelled after completion', async t => {
  const {mkdtempSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'homework-restart-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'db');let now=Date.parse('2026-12-01T14:00:00Z');
  function open(){const store=openLearningStore(path,{secret:'fixture',now:()=>now});const outbox=createOutbox(store),family=createFamily(store),profiles=createProfiles(store,family.access),blocks=createBlocks(store,{access:family.access,media:new Map(store.config.lessons.map(l=>[l.clip,{}])),enqueue:outbox.enqueue}),reminders=createReminders(store,{family,profiles,blocks,outbox,enabled:true});return {store,outbox,blocks,reminders};}
  let x=open();x.store.observe({id:1});x.store.pay(1,x.store.checkout(1,{buyerRole:'athlete'}).id);x.blocks.open(1,'lesson-1');x.blocks.watch(1,'lesson-1');x.reminders.setPreferences(1,{enabled:1});
  now+=3*day;x.reminders.plan();x.store.close();x=open();now+=60*60_000;let sent=0;await x.outbox.tick(async()=>{sent++;return {message_id:1};},x.reminders.preparation);
  assert.equal(sent,1);x.store.close();x=open();now+=day;x.reminders.plan();await x.outbox.tick(async()=>{sent++;return {message_id:2};},x.reminders.preparation);assert.equal(sent,1);
  x.blocks.homework(1,'lesson-1','done');assert.equal(x.store.one("SELECT count(*) n FROM outbox WHERE kind='homework'").n,1);x.store.close();
});

test('homework waits for the daily cap and completion cancels a pending reminder', async t => {
  const {store,reminders,blocks,sent,send,advance}=setup(t);reminders.setPreferences(1,{enabled:1});
  advance(3*day);reminders.plan();advance(day-5*60_000);
  store.run("INSERT INTO outbox(key,recipient,kind,priority,due_at,data,status,sent_at) VALUES('other',1,'checkin',3,?,'{}','sent',?)",store.now(),store.now());
  await send();assert.equal(sent.length,0);const task=store.one("SELECT * FROM outbox WHERE kind='homework'");assert.equal(task.due_at,store.now()+day);
  blocks.homework(1,'lesson-1','done');advance(day);await send();assert.equal(sent.length,0);
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?',task.key).status,'cancelled');
});

test('changing time zone before delivery waits for the current local evening', async t => {
  const {store,reminders,profiles,member,sent,send,advance}=setup(t);
  reminders.setPreferences(1,{enabled:1});advance(3*day);reminders.plan();profiles.saveField(1,'zone','+00:00');
  advance(day-5*60_000);await send();assert.equal(sent.length,0);
  const job=store.one("SELECT * FROM outbox WHERE kind='homework'");assert.equal(job.due_at,Date.parse('2026-12-05T18:00:00Z'));
  advance(job.due_at-store.now());await send();assert.equal(sent.length,1);assert.equal(JSON.parse(job.data).enrollment_id,member.id);
});

test('after-training follow-up never shifts through quiet hours to the next morning', async t => {
  const {store,reminders,profiles,member,sent,send,advance}=setup(t);
  store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
  reminders.setPreferences(1,{enabled:1,quiet_start:21*60,quiet_end:9*60});profiles.saveSlot(1,{weekday:4,start:19*60,end:20*60});
  advance(day);reminders.plan();const job=store.one("SELECT * FROM outbox WHERE kind='training'");
  assert.equal(job.due_at,Date.parse('2026-12-03T18:00:00Z'));assert.equal(job.expires_at,job.due_at+15*60_000);
  advance(job.due_at-store.now());await send();assert.equal(sent.length,0);
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?',job.key).status,'cancelled');
  advance(12*60*60_000);reminders.plan();await send();assert.equal(sent.length,0);
  assert.equal(JSON.parse(job.data).enrollment_id,member.id);
});

 test('learning reminders default on without a preferences row', t => {
  const {store, reminders, advance}=setup(t);
  assert.equal(reminders.preferences(1).enabled,1);
  advance(3*day); reminders.plan();
  assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='homework'").n,1);
 });

test('habit settings, cadence and pause are enforced at delivery', async t => {
  const {store,reminders,profiles,sent,send,advance}=setup(t);
  const picker=reminders.handle({id:1,action:'habit:add:lesson-1'});
  assert.ok(picker.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='habit:set:lesson-1:training'));
  reminders.handle({id:1,action:'habit:set:lesson-1:training'});
  const h=store.one('SELECT * FROM habits WHERE enrollment_id=(SELECT id FROM enrollments LIMIT 1)');
  profiles.saveSlot(1,{weekday:4,start:18*60,end:19*60});
  advance(2*day-41*60_000); reminders.plan(); advance(60_000); await send();
  assert.equal(sent.length,1); assert.match(sent[0].text,/Практика/);
  reminders.handle({id:1,action:'habit:pause:'+h.id});
  advance(7*day); reminders.plan(); await send(); assert.equal(sent.length,1);
});

test('habit does not overlap homework, and disabling its type cancels pending delivery', async t => {
  const {store,reminders,sent,send,advance}=setup(t);
  reminders.putHabit(1,'lesson-1','daily');
  advance(4*day-5*60_000); reminders.plan(); await send();
  assert.equal(sent.length,1); assert.match(sent[0].text,/задани/i);
  advance(day); reminders.plan();
  reminders.handle({id:1,action:'pref:kind:habit'}); await send();
  assert.equal(sent.length,1);
  assert.equal(JSON.parse(reminders.preferences(1).disabled).includes('habit'),true);
  assert.ok(store.one("SELECT count(*) n FROM outbox WHERE kind='habit' AND status='cancelled'").n>=1);
});

test('stale habit jobs are not delivered after the local date changes', async t => {
  const {reminders,sent,send,advance}=setup(t);
  reminders.putHabit(1,'lesson-1','daily');
  advance(day-5*60_000); reminders.plan();
  advance(day); await send(); assert.equal(sent.length,0);
});

test('habit yields to a training reminder on the same day', async t => {
  const {store,reminders,profiles,sent,send,advance}=setup(t);
  store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
  profiles.saveSlot(1,{weekday:4,start:18*60,end:19*60});
  reminders.putHabit(1,'lesson-1','training');
  advance(2*day-41*60_000); reminders.plan(); advance(60_000); await send();
  assert.equal(sent.length,0);
  advance(2*60*60_000+35*60_000); await send();
  assert.equal(sent.length,1); assert.match(sent[0].text,/Как прошла тренировка/);
});

function connectParent({family}) {
  const invite=family.createInvite(1), request=family.request(2,invite.token);
  family.verify(1,invite.id,request.code); family.confirm(1,request.id,request.version);
  grantSummary(family,2);
}

test('parent receives combined weekly and inactivity report without personal content', async t => {
  const ctx=setup(t),{store,reminders,blocks,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan();
  store.event('private_answer',2,{text:'секретный личный ответ'});
  const settings=reminders.handle({id:1,action:'parent-notifications'});
  assert.equal(settings.reply_markup.inline_keyboard.flat().filter(x=>x.callback_data.startsWith('parent-pref:type:')).length,5);
  advance(7*day); blocks.handle({id:1,action:'course'}); reminders.plan(); await send();
  const parent=sent.filter(x=>x.chat_id===1);
  assert.equal(parent.length,1); assert.match(parent[0].text,/7 дней/); assert.match(parent[0].text,/Еженедельный отчёт/);
  assert.doesNotMatch(parent[0].text,/Выбрать одну посильную задачу|секретный личный ответ/);
  reminders.plan(); await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,1);
  assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='parent-report' AND status='sent'").n,1);
});

test('parent report responds to athlete completion, respects preferences and checks the link at send', async t => {
  const ctx=setup(t),{store,reminders,blocks,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(3*day);
  blocks.homework(2,'lesson-1','done'); reminders.plan();
  assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='parent-progress'").n,1);
  reminders.handle({id:1,action:'parent-pref:type:complete'}); await send();
  assert.equal(sent.filter(x=>x.chat_id===1).length,0);
  advance(4*day); reminders.plan();
  store.run("UPDATE family_links SET active=0 WHERE enrollment_id=(SELECT id FROM enrollments LIMIT 1)");
  await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,0);
});

test('parent report does not backfill pre-connection events and athlete actions reset inactivity', async t => {
  const ctx=setup(t),{store,reminders,blocks,sent,send,advance}=ctx;
  blocks.homework(1,'lesson-1','done'); connectParent(ctx); reminders.plan();
  assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='parent-report'").n,0);
  advance(6*day); blocks.open(2,'lesson-1'); blocks.watch(2,'lesson-1');
  // Rewatching is intentionally not an activity transition; use an actual habit check.
  const h=reminders.putHabit(2,'lesson-1','daily'); reminders.mark(2,h.id,'done');
  advance(day); reminders.plan(); await send();
  const parent=sent.find(x=>x.chat_id===1);
  assert.ok(parent); assert.match(parent.text,/Еженедельный отчёт/); assert.doesNotMatch(parent.text,/7 дней/);
});

test('parent opening report honours quiet hours and rechecks access', async t => {
  const ctx=setup(t),{store,reminders,blocks,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(3*day); blocks.homework(2,'lesson-1','done');
  advance(4*day); reminders.handle({id:1,action:'parent-pref:type:weekly'}); reminders.handle({id:1,action:'parent-pref:type:inactive'});
  let form; const begin=kind=>{form={kind};};
  reminders.handle({id:1,action:'parent-pref:quiet',begin});
  reminders.handle({id:1,action:'input',form,input:'18:00–19:00',clear:()=>{}});
  reminders.plan(); await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,0);
  const job=store.one("SELECT * FROM outbox WHERE kind='parent-progress'"); assert.equal(job.status,'pending');
  advance(job.due_at-store.now()); await send();
  const parent=sent.filter(x=>x.chat_id===1); assert.equal(parent.length,1); assert.match(parent[0].text,/Открыт новый блок/);
});

test('parent course completion is sent once without duplicate block completion', async t => {
  const ctx=setup(t),{reminders,blocks,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(1);
  for(let i=1;i<=6;i++){
    if(i>1){advance(7*day);blocks.open(2,`lesson-${i}`);blocks.watch(2,`lesson-${i}`);}
    blocks.homework(2,`lesson-${i}`,'done');
  }
  reminders.plan(); await send();
  const parent=sent.filter(x=>x.chat_id===1); assert.equal(parent.length,1);
  assert.match(parent[0].text,/завершил курс/); assert.doesNotMatch(parent[0].text,/завершил блок/);
});

test('parent weekly cap suppresses a new report', async t => {
  const ctx=setup(t),{store,reminders,outbox,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(7*day);
  for(let i=0;i<3;i++) {
    outbox.enqueue({key:'cap-fixture:'+i,recipient:1,kind:'checkin',dueAt:store.now()-day*(i+1)});
    store.run("UPDATE outbox SET status='sent',sent_at=? WHERE key=?",store.now()-day*(i+1),'cap-fixture:'+i);
  }
  reminders.plan(); await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,0);
});

test('parent progress survives midnight quiet hours and is sent only once', async t => {
  const ctx=setup(t),{store,reminders,blocks,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(3*day+4*60*60_000);
  blocks.homework(2,'lesson-1','done'); reminders.plan(); await send();
  assert.equal(sent.filter(x=>x.chat_id===1).length,0);
  const job=store.one("SELECT * FROM outbox WHERE kind='parent-progress'"); assert.equal(job.status,'pending');
  advance(job.due_at-store.now()); await send();
  assert.equal(sent.filter(x=>x.chat_id===1).length,1); assert.match(sent.find(x=>x.chat_id===1).text,/завершил блок/);
  reminders.plan(); await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,1);
});

test('parent progress waits for weekly quota and combines pending events without replay', async t => {
  const ctx=setup(t),{store,reminders,blocks,outbox,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(3*day);
  for(let i=1;i<=3;i++) {
    outbox.enqueue({key:'parent-quota:'+i,recipient:1,kind:'checkin',dueAt:store.now()-i*day});
    store.run("UPDATE outbox SET status='sent',sent_at=? WHERE key=?",store.now()-i*day,'parent-quota:'+i);
  }
  blocks.homework(2,'lesson-1','done'); reminders.plan(); await send();
  assert.equal(sent.filter(x=>x.chat_id===1).length,0);
  advance(4*day); reminders.plan(); await send();
  assert.equal(sent.filter(x=>x.chat_id===1).length,1);
  const text=sent.find(x=>x.chat_id===1).text;
  assert.match(text,/завершил блок/); assert.match(text,/Открыт новый блок/);
  reminders.plan(); await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,1);
});

test('disabling a parent event drops queued and disabled-period events', async t => {
  const ctx=setup(t),{reminders,blocks,sent,send,advance}=ctx;
  connectParent(ctx); reminders.plan(); advance(3*day); blocks.homework(2,'lesson-1','done'); reminders.plan();
  reminders.handle({id:1,action:'parent-pref:type:complete'});
  reminders.handle({id:1,action:'parent-pref:type:complete'});
  await send(); assert.equal(sent.filter(x=>x.chat_id===1).length,0);
});

test('learning planning does not enable marketing when its separate switch is off', t => {
  const {store,family,profiles,blocks,outbox}=setup(t);
  store.run("UPDATE accounts SET audience='adult',marketing=1 WHERE id=3");
  const reminders=createReminders(store,{family,profiles,blocks,outbox,enabled:true,marketingEnabled:false});
  reminders.plan(); assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='marketing'").n,0);
});

test("announcements follow the existing release event through the final block",async t=>{
  const {blocks,sent,send,advance}=setup(t);
  for(let n=1;n<6;n++){
    const id='lesson-'+n;
    if(n>1){blocks.open(1,id);blocks.watch(1,id);}
    blocks.homework(1,id,"done");blocks.finish(1,id);
    advance(7*day);await send();await send();
    assert.equal(sent.length,n);
    assert.ok(sent.at(-1).text.startsWith("🎬 Блок "+(n+1)+". "));
    assert.ok(sent.at(-1).text.includes(n===5?"Финальный блок доступен к просмотру!":"Новый блок доступен к просмотру!"));
    assert.ok(sent.at(-1).reply_markup.inline_keyboard[0][0].url.endsWith("go_block_lesson-"+(n+1)));
  }
});

test('completed work during the pause never schedules calendar checkins, even with old jobs',async t=>{
  const {store,reminders,profiles,member,blocks,outbox,sent,send,advance}=setup(t);
  for(const weekday of [3,5])profiles.saveSlot(1,{weekday,start:19*60,end:21*60});
  blocks.homework(1,'lesson-1','done');
  outbox.enqueue({key:'legacy-checkin',recipient:1,kind:'checkin',data:{enrollment_id:member.id,profile_version:profiles.profile(member.id).version}});
  for(let n=0;n<6;n++){reminders.plan();await send();advance(day);}
  assert.deepEqual(sent,[]);
  assert.deepEqual(store.all("SELECT status FROM outbox WHERE kind='checkin'").map(x=>x.status),['cancelled']);
});

test('training delivery rechecks current assignment, clock, profile, mute, weekly cap and opt-outs',async t=>{
  for(const variant of ['completed','disabled','muted','cap','late','zone','removed','legacy','valid']){
    const {store,reminders,profiles,blocks,member,sent,send,advance}=setup(t);
    store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
    profiles.saveField(1,'zone','UTC+05:30');
    const slot=profiles.saveSlot(1,{weekday:4,start:18*60,end:19*60});
    advance(day);reminders.plan();reminders.plan();
    const job=store.one("SELECT * FROM outbox WHERE kind='training'");
    assert.equal(job.due_at,Date.parse('2026-12-03T14:30:00Z'));
    if(variant==='completed')blocks.homework(1,'lesson-1','done');
    if(variant==='disabled')reminders.setPreferences(1,{disabled:'["checkin"]'});
    if(variant==='muted')reminders.setPreferences(1,{muted_until:job.due_at+day});
    if(variant==='zone')profiles.saveField(1,'zone','Europe/Moscow');
    if(variant==='removed')profiles.removeSlot(1,slot.id);
    if(variant==='legacy')store.run("UPDATE outbox SET data=json_set(data,'$.cadence','training-v2') WHERE key=?",job.key);
    if(variant==='cap')for(let i=1;i<=3;i++)store.run("INSERT INTO outbox(key,recipient,kind,priority,due_at,data,status,sent_at) VALUES(?,1,'habit',3,?,'{}','sent',?)",'cap:'+i,store.now(),store.now()-i*day);
    advance(job.due_at-store.now()+(variant==='late'?16*60_000:0));await send();await send();
    assert.equal(sent.length,variant==='valid'?1:0,variant);
  }
});

test('default quiet hours allow the whole 22:00 minute and end at 09:00 local time', t=>{
  const {reminders,store}=setup(t);
  const p=reminders.preferences(1);
  assert.equal(store.one('SELECT count(*) n FROM notification_preferences').n,0);
  for(const [clock,muted] of [['21:59:59',false],['22:00:00',false],['22:00:59.999',false],['22:01:00',true],['08:59:59',true],['09:00:00',false]]){
    const time=Date.parse('2026-12-02T'+clock+'+05:30');
    assert.equal(reminders.quietUntil(time,'UTC+05:30',p)>time,muted,clock);
  }
  for(let i=0;i<2;i++)reminders.handle({id:1,action:'pref:toggle'});
  assert.equal(reminders.preferences(1).quiet_start,1321);
  assert.match(reminders.handle({id:1,action:'preferences'}).text,/22:01–09:00/);
  const form={kind:'pref:quiet'};
  reminders.handle({id:1,action:'input',form,input:'22:00–09:00',clear:()=>{}});
  reminders.handle({id:1,action:'pref:kind:habit'});
  const custom=reminders.preferences(1),at=Date.parse('2026-12-02T22:00:20+03:00');
  assert.equal(custom.quiet_start,1320);
  assert.ok(reminders.quietUntil(at,'Europe/Moscow',custom)>at);
});

test('parent quiet hours persist independently across notification switches',t=>{
  const ctx=setup(t);connectParent(ctx);
  const act=(action,extra={})=>ctx.reminders.handle({id:1,action,...extra});
  assert.match(act('parent-notifications').text,/22:01–09:00/);
  act('parent-pref:toggle');assert.match(act('parent-pref:toggle').text,/22:01–09:00/);
  assert.match(act('parent-pref:quiet',{begin:()=>{}}).text,/22:01–09:00/);
  act('input',{form:{kind:'parent-pref:quiet'},input:'21:00–09:00',clear:()=>{}});
  assert.match(act('parent-pref:type:weekly').text,/21:00–09:00/);
});

test('training queue respects both sides of 22:01 and never sends an expired question in the morning',async t=>{
  for(const delay of [0,59999,60000]){
    const {store,reminders,profiles,send,sent,advance}=setup(t);
    store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
    profiles.saveSlot(1,{weekday:3,start:19*60,end:21*60});
    reminders.plan();
    const due=Date.parse('2026-12-02T22:00:00+03:00');
    advance(due-store.now()+delay);await send();await send();
    assert.equal(sent.length,delay<60000?1:0);
    advance(11*60*60_000);await send();
    assert.equal(sent.length,delay<60000?1:0);
    assert.equal(store.one("SELECT status FROM outbox WHERE kind='training'").status,delay<60000?'sent':'cancelled');
  }
});

test('background worker dispatches once on its first 15-second tick after 22:00',async t=>{
  let now=Date.parse('2026-12-02T17:00:00+03:00');
  const app=createLearningApplication(':memory:',{secret:'fixture',enabled:true,now:()=>now,media:new Map([['lesson-1',{}]])});
  t.after(()=>app.close());
  app.store.observe({id:1});
  app.store.pay(1,app.store.checkout(1,{buyerRole:'athlete'}).id);
  app.store.run("UPDATE learning_catalogs SET content=json_set(content,'$.lessons[0].practiceType','training')");
  app.blocks.open(1,'lesson-1');app.blocks.watch(1,'lesson-1');
  app.profiles.saveSlot(1,{weekday:3,start:19*60,end:21*60});
  now=Date.parse('2026-12-02T21:59:55+03:00');
  t.mock.timers.enable({apis:['setInterval']});
  const sent=[];
  const stop=app.startWorker(async(_,body)=>{sent.push(body.text);return {message_id:123};});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  try {
    await flush();assert.deepEqual(sent,[]);
    now+=15000;t.mock.timers.tick(15000);await flush();
    assert.match(sent[0],/Как прошла тренировка/);
    now+=15000;t.mock.timers.tick(15000);await flush();
    assert.equal(sent.length,1);
  } finally {await stop();}
});
