import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLearningApplication } from '../src/learning/app.mjs';
import { consent, grantSummary } from './helpers/progress-sharing.mjs';
import { day } from '../src/learning/time.mjs';

function setup(t,role='athlete') {
  const dir=mkdtempSync(join(tmpdir(),'summary-'));
  let time=Date.UTC(2026,11,1,13), body=consent;
  const open=()=>createLearningApplication(join(dir,'db'),{
    secret:'fixture',username:'FixtureBot',now:()=>time,enabled:true,adminIds:new Set([90]),
    media:new Map([['lesson-6',{}],['lesson-1',{}],['notes-lesson-6',{type:'document'}]]),
    legalDocuments:()=>body && {status:'draft',documents:{consent:body}},
  });
  let app=open();
  t.after(()=>{app.close(); rmSync(dir,{recursive:true,force:true});});
  const buyer=role==='athlete'?1:2, guest=buyer===1?2:1;
  for(const id of [1,2,3]) app.store.observe({id});
  const member=app.store.pay(buyer,app.store.checkout(buyer,{buyerRole:role}).id);
  function connect(id=guest) {
    const inv=app.family.createInvite(buyer),r=app.family.request(id,inv.token);
    app.family.verify(buyer,inv.id,r.code);app.family.confirm(buyer,r.id,r.version);
  }
  connect();
  return {app,member,connect,advance:ms=>{time+=ms;},documents:value=>{body=value;},restart:()=>{app.close();return app=open();}};
}
const buttons=view=>view.reply_markup.inline_keyboard.flat().map(b=>b.callback_data);
function library(app,id=2) {
  for(const action of ['start','course','blocks','block:lesson-1','homework:lesson-1']) {
    assert.doesNotMatch(JSON.stringify(app.handle(id,action)),/Завершено блоков|Текущий блок|следующий блок откроется|✓|Пересмотреть|Выполнил|Видео просмотрено|есть сложность|Задания:/i);
  }
  assert.equal(app.handle(id,'video:lesson-6').clip,'lesson-6');
  assert.equal(app.handle(id,'notes:lesson-6').documentClip,'notes-lesson-6');
  assert.equal(app.blocks.overview(id).status,'library');
  assert.equal(app.blocks.progress(id,'lesson-1').homework_status,undefined);
  assert.ok(!buttons(app.handle(id,'settings')).includes('parent-notifications'));
  assert.doesNotMatch(app.handle(id,'parent-pref:toggle').text,/включены|выключены/);
}

for(const role of ['athlete','parent']) test(role+' buyer: previous and new work requires a separate decision for this pair',t=>{
  const ctx=setup(t,role), {app,advance,member}=ctx, {family,blocks,store}=app, {sharing}=family;
  blocks.open(1,'lesson-1');blocks.watch(1,'lesson-1');blocks.homework(1,'lesson-1','difficulty');
  const first=sharing.state(1);
  assert.equal(first.age,'unknown');
  assert.ok(buttons(app.handle(1,'settings')).includes('family'));
  library(app);
  assert.throws(()=>sharing.decide(2,first.revision,'allow14plus'));
  const declined=sharing.decide(1,first.revision,'decline');
  assert.throws(()=>sharing.decide(1,first.revision,'allow14plus'));
  assert.equal(declined.allowed,false);
  const grant=grantSummary(family,1);
  assert.equal(grant.age,'14plus');
  assert.match(app.handle(2,'course').text,/есть сложность/);
  assert.equal(blocks.progress(2,'lesson-1').watched_at,undefined);
  assert.ok(buttons(app.handle(2,'settings')).includes('parent-notifications'));
  advance(1000);blocks.homework(1,'lesson-1','done');
  assert.match(app.handle(2,'course').text,/Завершено блоков: 1 из 6/);
  app.reminders.plan();
  const job=store.one("SELECT * FROM outbox WHERE kind='parent-progress'");
  assert.equal(job.status,'pending');
  const old={...job,data:JSON.parse(job.data)};
  const before=store.all('SELECT * FROM block_progress');
  sharing.decide(1,grant.revision,'revoke');
  assert.equal(store.one('SELECT status FROM outbox WHERE key=?',job.key).status,'cancelled');
  assert.equal(app.prepareNotice(old),undefined);
  library(app);
  assert.equal(family.access(1).id,member.id);
  assert.deepEqual(store.all('SELECT * FROM block_progress'),before);
  advance(1000);grantSummary(family,1);
  assert.equal(app.prepareNotice(old),undefined);
  app.reminders.plan();
  assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='parent-progress' AND status='pending'").n,0);
  assert.equal(store.one("SELECT count(*) n FROM progress_decisions WHERE athlete_id=1 AND parent_id=2").n,4);
  const restarted=ctx.restart();
  assert.equal(restarted.family.sharing.canView(2),true);
  assert.equal(restarted.prepareNotice(old),undefined);
});

test('same accounts reconnecting or replacing a parent cannot reuse an old decision or button',t=>{
  const {app,connect,member}=setup(t);
  const {family}=app;
  const grant=grantSummary(family,1);
  for (const id of [2,3]) {
    family.repair(member.id,{actorId:90});
    assert.equal(family.sharing.state(1),undefined);
    connect(id);
    library(app,id);
    assert.notEqual(family.sharing.state(1).linkId,grant.linkId);
    assert.throws(()=>family.sharing.decide(1,grant.revision,'allow14plus'));
    grantSummary(family,1);
    assert.equal(family.sharing.canView(id),true);
  }
  assert.equal(family.sharing.canView(2),false);
});

test('under-14 declaration blocks later clicks even after a new link and restart',t=>{
  const ctx=setup(t), {family}=ctx.app;
  family.sharing.decide(1,family.sharing.state(1).revision,'under14');
  assert.throws(()=>grantSummary(family,1));
  family.repair(ctx.member.id,{actorId:90});ctx.connect(3);
  const next=ctx.restart();
  assert.equal(next.family.sharing.state(1).age,'under14');
  assert.throws(()=>grantSummary(next.family,1));
  library(next,3);
});

test('outdated, changed and missing documents fail closed while withdrawal stays available',t=>{
  const {app,documents}=setup(t);
  const {family}=app;
  documents('## 2. Семейный доступ\nСтарый текст');
  assert.throws(()=>grantSummary(family,1));
  documents(consent);
  const before=family.sharing.state(1);
  documents(consent+' Новая редакция.');
  assert.throws(()=>family.sharing.decide(1,before.revision,'allow14plus'));
  grantSummary(family,1);
  documents(consent);
  library(app);
  documents(undefined);
  const stale=family.sharing.state(1);
  assert.equal(stale.granted,true);
  assert.equal(stale.canGrant,false);
  family.sharing.decide(1,stale.revision,'revoke');
  documents(consent+' Новая редакция.');
  library(app);
});

test('withdrawal after preparing an actual weekly report prevents its Telegram call',async t=>{
  const {app,advance}=setup(t);
  const {family,outbox,reminders}=app;
  const grant=grantSummary(family,1);
  advance(7*day+2*3600000);
  reminders.plan();
  const report=app.store.one("SELECT * FROM outbox WHERE kind='parent-report'");
  let prepared=false,calls=0;
  await outbox.tick(async()=>{calls++;},job=>{
    const notice=app.prepareNotice(job);
    prepared=notice?.text.includes('Еженедельный отчёт');
    family.sharing.decide(1,grant.revision,'revoke');
    return notice;
  },report.key);
  assert.ok(prepared); assert.equal(calls,0);
  assert.equal(app.store.one('SELECT status FROM outbox WHERE key=?',report.key).status,'cancelled');
});

test('migration keeps the old pair and library but cancels previously queued reports without inferring permission',t=>{
  const ctx=setup(t),{app,member}=ctx,{store}=app;
  store.db.exec(`DROP TRIGGER family_link_created; DROP TRIGGER family_link_changed;
    ALTER TABLE family_links DROP COLUMN link_id; DROP TABLE progress_decisions;
    DELETE FROM learning_migrations WHERE name IN ('progress-sharing-1','parent-notifications-consent-1');`);
  store.run("INSERT INTO parent_notification_preferences VALUES(2,?,'legacy',0,1,'[]',1321,540)",member.id);
  store.run("INSERT INTO parent_notification_events VALUES('old',2,?,'legacy','weekly',0,'pending')",member.id);
  for(const kind of ['parent-report','parent-progress']) {
    app.outbox.enqueue({key:kind,kind,recipient:2,data:{enrollment_id:member.id,link_event:'legacy'}});
  }
  const upgraded=ctx.restart();
  library(upgraded);
  assert.equal(upgraded.store.one('SELECT state FROM parent_notification_events').state,'discarded');
  assert.equal(upgraded.store.one("SELECT count(*) n FROM outbox WHERE status='cancelled' AND kind LIKE 'parent-%'").n,2);
  assert.equal(upgraded.family.sharing.state(1).allowed,false);
  grantSummary(upgraded.family,1);
  assert.equal(upgraded.family.sharing.canView(2),true);
  assert.equal(upgraded.prepareNotice({kind:'parent-progress',recipient:2,data:{enrollment_id:member.id,link_event:'legacy'}}),undefined);
});
