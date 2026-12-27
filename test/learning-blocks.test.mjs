import { legalDocuments, grantSummary } from './helpers/progress-sharing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {openLearningStore} from '../src/learning/store.mjs';
import {createBlocks} from '../src/learning/blocks.mjs';
import {createFamily} from '../src/learning/family.mjs';
import {showDate} from '../src/learning/time.mjs';
function setup(){let time=1000;const s=openLearningStore(':memory:',{secret:'blocks-tests',now:()=>time});for(const id of [1,2])s.observe({id});const order=s.checkout(1,{buyerRole:'parent'}),e=s.pay(1,order.id);const f=createFamily(s,{legalDocuments});const jobs=[];const options={sharing:f.sharing,access:f.access,media:new Map(s.config.lessons.map(l=>[l.clip,{}])),profile:()=>({zone:'Europe/Moscow'}),enqueue:j=>jobs.push(j)};const b=createBlocks(s,options);return {s,f,b,e,jobs,options,tick:ms=>time+=ms};}
const complete=(b,id,bid)=>{b.open(id,bid);b.watch(id,bid);b.homework(id,bid,'done');b.finish(id,bid);};
test('first block is immediate and forged steps/closed assets denied',()=>{const {s,b}=setup();assert.equal(b.overview(1).status,'active');assert.equal(b.progress(1,'lesson-1').state,'available');assert.throws(()=>b.watch(1,'lesson-1'));assert.throws(()=>b.homework(1,'lesson-1','done'));assert.throws(()=>b.finish(1,'lesson-1'));assert.throws(()=>b.open(1,'lesson-2'));assert.throws(()=>b.handle({id:1,action:'homework:lesson-1'}));assert.throws(()=>b.open(2,'lesson-1'));s.close();});
test('start, watch, partial/difficulty/later do not finish and explicit done enables finish',()=>{const {s,b}=setup();b.open(1,'lesson-1');assert.equal(b.progress(1,'lesson-1').state,'started');b.watch(1,'lesson-1');for(const status of ['partial','difficulty','later']){b.homework(1,'lesson-1',status);assert.throws(()=>b.finish(1,'lesson-1'));}b.homework(1,'lesson-1','done');assert.equal(b.finish(1,'lesson-1').state,'completed');s.close();});
test('168 hours boundary persisted and repeated completion does not move opening',()=>{const {s,b,jobs,tick,options}=setup();complete(b,1,'lesson-1');const p=b.progress(1,'lesson-2');const original=b.progress(1,'lesson-1').completed_at;assert.equal(jobs.length,1);assert.equal(jobs[0].dueAt,original+168*3600000);tick(168*3600000-1);assert.throws(()=>b.open(1,'lesson-2'));assert.equal(b.overview(1).status,'pause');const restored=createBlocks(s,options);restored.finish(1,'lesson-1');assert.equal(jobs.length,1);assert.equal(restored.progress(1,'lesson-2').opens_at,p.opens_at);tick(1);restored.open(1,'lesson-2');tick(1);restored.open(1,'lesson-2');assert.equal(restored.progress(1,'lesson-1').completed_at,original);s.close();});
test('six blocks complete with five queue jobs and durable unique completion events',()=>{const {s,b,jobs,tick}=setup();for(let i=1;i<=6;i++){complete(b,1,`lesson-${i}`);b.finish(1,`lesson-${i}`);if(i<6)tick(168*3600000);}assert.equal(b.overview(1).status,'completed');assert.equal(b.overview(1).completed,6);assert.equal(jobs.length,5);assert.equal(s.one("SELECT count(*) n FROM events WHERE type='block_completed'").n,6);b.open(1,'lesson-1');assert.equal(b.overview(1).completed,6);s.close();});
test('parent library can view every asset but cannot mutate shared progress',()=>{const {s,f,b,e}=setup();b.open(1,'lesson-1');const inv=f.createInvite(1),r=f.request(2,inv.token);f.verify(1,inv.id,r.code);f.confirm(1,r.id,r.version);const before=s.all('SELECT * FROM block_progress');b.open(1,'lesson-6');b.handle({id:1,action:'homework:lesson-6'});assert.deepEqual(s.all('SELECT * FROM block_progress'),before);for(const fn of [()=>b.watch(1,'lesson-1'),()=>b.homework(1,'lesson-1','done'),()=>b.finish(1,'lesson-1')])assert.throws(fn);assert.throws(()=>b.open(2,'lesson-6'));b.watch(2,'lesson-1');assert.equal(b.overview(2).enrollment_id,e.id);s.close();});
test('missing media does not record start and enqueue failure rolls back completion',()=>{const {s,b,options}=setup();options.media.clear();assert.throws(()=>b.open(1,'lesson-1'));assert.equal(b.progress(1,'lesson-1').started_at,undefined);options.media.set('lesson-1',{});b.open(1,'lesson-1');b.watch(1,'lesson-1');const failing=createBlocks(s,{...options,enqueue:()=>{throw new Error('queue unavailable');}});assert.throws(()=>failing.homework(1,'lesson-1','done'));assert.equal(b.progress(1,'lesson-1').homework_status,null);assert.equal(b.progress(1,'lesson-1').completed_at,null);assert.equal(s.one("SELECT count(*) n FROM events WHERE type='block_completed'").n,0);s.close();});

const buttons=screen=>screen.reply_markup.inline_keyboard.flat();
test('resume shows saved private assignment status and prioritizes assignment',()=>{const {s,b}=setup();b.open(1,'lesson-1');assert.match(b.handle({id:1,action:'watch:lesson-1'}).text,/Видео просмотрено\. Задание: ещё не отмечено/);for(const [status,label] of [['later','Позже'],['partial','Частично'],['difficulty','Возникла сложность']]){b.homework(1,'lesson-1',status);const before=s.all('SELECT * FROM block_progress');const card=b.handle({id:1,action:'block:lesson-1'});assert.match(card.text,new RegExp(label));assert.match(b.handle({id:1,action:'homework:lesson-1'}).text,new RegExp(label));assert.equal(buttons(card)[0].text,'✍️ Продолжить задание');assert.equal(buttons(card)[0].callback_data,'homework:lesson-1');assert.deepEqual(s.all('SELECT * FROM block_progress'),before);}b.homework(1,'lesson-1','done');const card=b.handle({id:1,action:'block:lesson-1'});assert.match(card.text,/Блок завершён/);assert.ok(!buttons(card).some(x=>x.text==='📚 Завершить блок'));s.close();});
test('parent summary shows current block and opening without assignment status',()=>{const {s,f,b}=setup();b.open(1,'lesson-1');const inv=f.createInvite(1),r=f.request(2,inv.token);f.verify(1,inv.id,r.code);f.confirm(1,r.id,r.version);b.watch(2,'lesson-1');b.homework(2,'lesson-1','difficulty');const card=b.handle({id:1,action:'block:lesson-1'});assert.doesNotMatch(card.text,/Возникла сложность|Задание:/);grantSummary(f,2);let summary=b.handle({id:1,action:'course'});assert.match(summary.text,/Текущий блок: 1\./);assert.match(summary.text,/есть сложность/);b.homework(2,'lesson-1','done');b.finish(2,'lesson-1');summary=b.handle({id:1,action:'course'});assert.match(summary.text,/Текущий блок: 2\./);assert.ok(summary.text.includes(showDate(b.progress(2,'lesson-2').opens_at,'Europe/Moscow')));assert.doesNotMatch(summary.text,/Выполнил|Возникла сложность/);s.close();});
test('finish immediately reports opening, pause navigation and final library',()=>{const {s,b,jobs,tick}=setup();b.open(1,'lesson-1');b.watch(1,'lesson-1');b.homework(1,'lesson-1','done');const result=b.handle({id:1,action:'finish:lesson-1'});assert.ok(result.text.includes(showDate(b.progress(1,'lesson-2').opens_at,'Europe/Moscow')));assert.equal(jobs.length,1);const paused=b.handle({id:1,action:'block:lesson-2'});assert.ok(!buttons(paused).some(x=>x.callback_data==='block:lesson-2'));assert.ok(buttons(paused).some(x=>x.callback_data==='blocks'));assert.ok(buttons(paused).some(x=>x.callback_data==='block:lesson-1'));assert.ok(buttons(b.handle({id:1,action:'block:lesson-1'})).some(x=>x.callback_data==='video:lesson-1'));b.handle({id:1,action:'finish:lesson-1'});assert.equal(jobs.length,1);for(let i=2;i<=6;i++){tick(168*3600000);b.open(1,`lesson-${i}`);b.watch(1,`lesson-${i}`);b.homework(1,`lesson-${i}`,'done');const completed=b.handle({id:1,action:`finish:lesson-${i}`});if(i===6){assert.match(completed.text,/Курс завершён/);assert.ok(buttons(completed).some(x=>x.callback_data==='blocks'));}}assert.equal(jobs.length,5);s.close();});

test('навигация и задание компактны, кнопка конспекта требует подключённый PDF',()=>{const {s,b,options}=setup();options.media.set('notes-lesson-1',{});const home=b.handle({id:1,action:'course'});assert.ok(buttons(home).some(x=>x.callback_data==='blocks'));assert.ok(!buttons(home).some(x=>x.callback_data==='course'||x.callback_data==='family'));const list=b.handle({id:1,action:'blocks'});assert.ok(!buttons(list).some(x=>['blocks','settings'].includes(x.callback_data)));assert.throws(()=>b.handle({id:1,action:'notes:lesson-1'}),/Конспект временно недоступен/);assert.ok(!buttons(b.handle({id:1,action:'block:lesson-1'})).some(x=>x.callback_data.startsWith('notes:')));b.open(1,'lesson-1');const hw=b.handle({id:1,action:'watch:lesson-1'});assert.deepEqual(buttons(hw).map(x=>x.text),['✅ Выполнил','⏸️ Продолжу позже','💬 Нужна помощь','🔙 Назад']);b.handle({id:1,action:'hw:lesson-1:done'});assert.ok(!buttons(b.handle({id:1,action:'block:lesson-1'})).some(x=>x.callback_data==='finish:lesson-1'));s.close();});

test('watch anchors the clock; homework gates and completes at three days or later',()=>{
  const {s,b,jobs,tick}=setup(), day=86400000;
  b.open(1,'lesson-1'); b.watch(1,'lesson-1');const watched=b.progress(1,'lesson-1').watched_at;
  tick(3*day);b.watch(1,'lesson-1');assert.equal(b.progress(1,'lesson-1').watched_at,watched);
  b.homework(1,'lesson-1','done');assert.equal(b.progress(1,'lesson-2').opens_at,watched+7*day);assert.equal(jobs[0].dueAt,watched+7*day);
  tick(4*day-1);assert.throws(()=>b.open(1,'lesson-2'));tick(1);b.open(1,'lesson-2');b.watch(1,'lesson-2');
  tick(8*day);assert.throws(()=>b.open(1,'lesson-3'));assert.equal(jobs.length,1);const doneAt=b.progress(1,'lesson-2').watched_at+8*day;
  b.homework(1,'lesson-2','done');assert.equal(b.progress(1,'lesson-3').opens_at,doneAt);b.open(1,'lesson-3');
  tick(day);b.homework(1,'lesson-2','done');b.finish(1,'lesson-2');assert.equal(b.progress(1,'lesson-2').completed_at,doneAt);assert.equal(jobs.length,2);s.close();
});

test('remaining time rounds up and keeps the selected unit thresholds',async()=>{
  const {showRemaining}=await import('../src/learning/time.mjs');
  assert.equal(showRemaining(1),'1 мин');assert.equal(showRemaining(3599999),'60 мин');assert.equal(showRemaining(3600000),'1 ч 0 мин');
  assert.equal(showRemaining(86399999),'24 ч 0 мин');assert.equal(showRemaining(86400000),'1 дн 0 ч 0 мин');assert.equal(showRemaining(0),'0 мин');
});

test('legacy progress migration adjusts only pending notices and preserves already open access',async()=>{
  const {createOutbox}=await import('../src/learning/outbox.mjs');
  const {s,b,e,options,tick}=setup(), outbox=createOutbox(s), day=86400000;
  b.open(1,'lesson-1');b.watch(1,'lesson-1');const watched=b.progress(1,'lesson-1').watched_at;tick(3*day);
  s.run("UPDATE block_progress SET homework_status='done',completed_at=? WHERE enrollment_id=? AND block_id='lesson-1'",s.now(),e.id);
  s.run("INSERT INTO block_progress(enrollment_id,block_id,version,opens_at) VALUES(?, 'lesson-2',1,?)",e.id,s.now()+7*day);
  outbox.enqueue({key:`block-open:${e.id}:lesson-2`,recipient:1,kind:'block-open',dueAt:s.now()+7*day,data:{enrollment_id:e.id,block_id:'lesson-2'}});
  s.run("DELETE FROM learning_migrations WHERE name='blocks-watch-clock-1'");
  const migrated=createBlocks(s,{...options,enqueue:outbox.enqueue});
  assert.equal(migrated.progress(1,'lesson-2').opens_at,watched+7*day);assert.equal(s.one('SELECT due_at FROM outbox').due_at,watched+7*day);
  s.run("UPDATE block_progress SET opens_at=? WHERE enrollment_id=? AND block_id='lesson-2'",watched,e.id);
  s.run("UPDATE outbox SET status='uncertain',due_at=123");s.run("DELETE FROM learning_migrations WHERE name='blocks-watch-clock-1'");
  createBlocks(s,{...options,enqueue:outbox.enqueue});assert.equal(migrated.progress(1,'lesson-2').opens_at,watched);assert.equal(s.one('SELECT due_at FROM outbox').due_at,123);assert.equal(s.one('SELECT status FROM outbox').status,'uncertain');s.close();
});

test('legacy done completes from reliable event and rolls back if enqueue fails',async()=>{
  const {createOutbox}=await import('../src/learning/outbox.mjs');const {s,b,e,options,tick}=setup(), outbox=createOutbox(s), day=86400000;
  b.open(1,'lesson-1');b.watch(1,'lesson-1');const watched=b.progress(1,'lesson-1').watched_at;tick(3*day);const done=s.now();
  s.run("UPDATE block_progress SET homework_status='done' WHERE enrollment_id=? AND block_id='lesson-1'",e.id);s.event('homework_status',1,{block_id:'lesson-1',status:'done'});tick(day);
  s.run("DELETE FROM learning_migrations WHERE name='blocks-watch-clock-1'");
  assert.throws(()=>createBlocks(s,{...options,enqueue:()=>{throw Error('queue failure')}}));assert.equal(b.progress(1,'lesson-1').completed_at,null);
  const migrated=createBlocks(s,{...options,enqueue:outbox.enqueue});assert.equal(migrated.progress(1,'lesson-1').completed_at,done);assert.equal(migrated.progress(1,'lesson-2').opens_at,watched+7*day);assert.equal(s.one('SELECT count(*) n FROM outbox').n,1);s.close();
});

test('главная завершённого курса упоминает завершение один раз',()=>{const {s,b}=setup();for(let i=1;i<=6;i++){b.open(1,'lesson-'+i);b.watch(1,'lesson-'+i);b.homework(1,'lesson-'+i,'done');if(i<6)s.run('UPDATE block_progress SET opens_at=? WHERE enrollment_id=(SELECT id FROM enrollments WHERE buyer_id=1) AND block_id=?',0,'lesson-'+(i+1));}const home=b.handle({id:1,action:'course'});assert.equal((home.text.match(/Курс завершён\./g)||[]).length,1);s.close();});

test('video revisit opens the saved assignment without recording another watch',()=>{
  const {s,b,jobs,tick}=setup();
  const first=b.handle({id:1,action:'video:lesson-1'});
  assert.ok(buttons(first).some(x=>x.text==='✅ Я посмотрел'&&x.callback_data==='watch:lesson-1'));
  assert.ok(!buttons(first).some(x=>x.text.includes('блок')));
  b.handle({id:1,action:'watch:lesson-1'});
  b.handle({id:1,action:'hw:lesson-1:later'});
  const before=s.all('SELECT * FROM block_progress');
  const events=s.one("SELECT count(*) n FROM events WHERE type='architecture_transition'").n;
  tick(1000);
  const reopened=b.handle({id:1,action:'video:lesson-1'});
  assert.ok(buttons(reopened).some(x=>x.text==='📝 К заданию'&&x.callback_data==='homework:lesson-1'));
  assert.ok(!buttons(reopened).some(x=>x.callback_data==='watch:lesson-1'));
  assert.match(b.handle({id:1,action:'homework:lesson-1'}).text,/Позже/);
  assert.deepEqual(s.all('SELECT * FROM block_progress'),before);
  assert.equal(s.one("SELECT count(*) n FROM events WHERE type='architecture_transition'").n,events);
  assert.equal(jobs.length,0);assert.throws(()=>b.handle({id:1,action:'video:lesson-2'}));
  s.close();
});

test('video and assignment navigation follows available neighbours and protects stale callbacks',()=>{
  const {s,f,b,tick}=setup();
  b.handle({id:1,action:'video:lesson-1'});b.handle({id:1,action:'watch:lesson-1'});
  for(const action of ['video:lesson-1','homework:lesson-1']) assert.ok(!buttons(b.handle({id:1,action})).some(x=>x.callback_data==='video:lesson-2'));
  b.handle({id:1,action:'hw:lesson-1:done'});tick(168*3600000);
  for(const action of ['video:lesson-1','homework:lesson-1']) {
    const nav=buttons(b.handle({id:1,action}));
    assert.ok(nav.some(x=>x.text==='➡️ Следующий блок →'&&x.callback_data==='video:lesson-2'));
    assert.ok(!nav.some(x=>x.text==='🔙 ← Предыдущий блок'));
  }
  b.handle({id:1,action:'video:lesson-2'});b.handle({id:1,action:'watch:lesson-2'});
  for(const action of ['video:lesson-2','homework:lesson-2']) {
    const nav=buttons(b.handle({id:1,action}));
    assert.ok(nav.some(x=>x.text==='🔙 ← Предыдущий блок'&&x.callback_data==='video:lesson-1'));
    assert.ok(!nav.some(x=>x.callback_data==='video:lesson-3'));
  }
  assert.throws(()=>b.handle({id:2,action:'video:lesson-2'}));
  assert.throws(()=>b.handle({id:1,action:'video:lesson-3'}));
  const inv=f.createInvite(1),r=f.request(2,inv.token);f.verify(1,inv.id,r.code);f.confirm(1,r.id,r.version);
  for(const action of ['video:lesson-6','homework:lesson-6']) {
    const nav=buttons(b.handle({id:1,action}));
    assert.ok(nav.some(x=>x.text==='🔙 ← Предыдущий блок'&&x.callback_data==='video:lesson-5'));
    assert.ok(!nav.some(x=>x.text==='➡️ Следующий блок →'));
  }
  assert.throws(()=>b.handle({id:2,action:'video:lesson-6'}));
  s.close();
});

test('parent home renders progress and provides all six videos and assignments without changes',()=>{
  const {s,f,b}=setup();
  const inv=f.createInvite(1),r=f.request(2,inv.token);f.verify(1,inv.id,r.code);f.confirm(1,r.id,r.version);
  const before=s.all('SELECT * FROM block_progress');
  grantSummary(f,2);
  const home=b.handle({id:1,action:'course'});
  assert.match(home.text,/Завершено блоков: 0 из 6/);
  assert.match(home.text,/Задания:/);
  assert.ok(buttons(home).some(x=>x.callback_data==='blocks' && x.text.includes('📚')));
  const list=b.handle({id:1,action:'blocks'});
  assert.doesNotMatch(JSON.stringify(list),/🔒|закрыт/);
  for(let i=1;i<=6;i++){
    const card=b.handle({id:1,action:`block:lesson-${i}`});
    assert.equal(card.text.split('\n')[0], `${['🎯','🌬️','👀','⛷️','🔄','🤝'][i-1]} Блок ${i} · ${s.config.lessons[i-1].topic}`);
    assert.ok(buttons(card).some(x=>x.callback_data===`video:lesson-${i}`));
    assert.ok(buttons(card).some(x=>x.callback_data===`homework:lesson-${i}`));
    const video=b.handle({id:1,action:`video:lesson-${i}`}); assert.ok(video.clip); assert.match(video.text,/^🎬 Блок/);
    const task=b.handle({id:1,action:`homework:lesson-${i}`}); assert.match(task.text,/^📝 Блок/); assert.ok(task.text.includes(s.config.lessons[i-1].practice));
  }
  assert.deepEqual(s.all('SELECT * FROM block_progress'),before);s.close();
});

test('PDF notes follow block access without requiring a watched mark', (t) => {
  const {s, f, b, options} = setup();
  t.after(() => s.close());
  for (let i = 1; i <= 6; i++) options.media.set(`notes-lesson-${i}`, {type: 'document'});
  const card = buttons(b.handle({id: 1, action: 'block:lesson-1'}));
  const video = card.findIndex(x => x.callback_data === 'video:lesson-1');
  assert.ok(video >= 0);
  assert.equal(card[video + 1].callback_data, 'notes:lesson-1');
  const before = s.all('SELECT * FROM block_progress');
  assert.equal(b.handle({id: 1, action: 'notes:lesson-1'}).documentClip, 'notes-lesson-1');
  for (let i = 2; i <= 6; i++) assert.throws(() => b.handle({id: 1, action: `notes:lesson-${i}`}));
  assert.throws(() => b.handle({id: 2, action: 'notes:lesson-1'}));

  const invite = f.createInvite(1);
  const request = f.request(2, invite.token);
  f.verify(1, invite.id, request.code);
  f.confirm(1, request.id, request.version);
  for (let i = 1; i <= 6; i++) {
    assert.equal(b.handle({id: 1, action: `notes:lesson-${i}`}).documentClip, `notes-lesson-${i}`);
  }
  assert.throws(() => b.handle({id: 2, action: 'notes:lesson-6'}));
  assert.deepEqual(s.all('SELECT * FROM block_progress'), before);
});

test('opening a video or saving its notes is not a watched mark', t => {
  const {s,b,options}=setup();
  t.after(()=>s.close());
  const view=action=>buttons(b.handle({id:1,action:action+':lesson-1'}));
  const label=()=>view('block').find(x=>x.callback_data==='video:lesson-1').text;
  assert.equal(label(),'▶️ Смотреть видео');
  assert.ok(!view('video').some(x=>x.callback_data==='notes:lesson-1'));
  assert.equal(label(),'▶️ Смотреть видео');
  options.media.set('notes-lesson-1',{type:'document'});
  const video=view('video');
  assert.equal(video[0].callback_data,'watch:lesson-1');
  assert.equal(video[1].callback_data,'notes:lesson-1');
  assert.equal(b.handle({id:1,action:video[1].callback_data}).documentClip,'notes-lesson-1');
  assert.equal(label(),'▶️ Смотреть видео');
  assert.throws(()=>view('homework'));
  view('watch');
  assert.equal(label(),'▶️ Пересмотреть видео');
  assert.equal(view('video')[0].callback_data,'homework:lesson-1');
  assert.equal(view('video')[1].callback_data,'notes:lesson-1');
});
