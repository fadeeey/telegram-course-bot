import test from 'node:test';
import assert from 'node:assert/strict';
import { instant, local, validZone, showDate } from '../src/learning/time.mjs';
import { createLearningApplication } from '../src/learning/app.mjs';
import { learningConfig } from '../src/learning/config.mjs';

const buttons = view => view.reply_markup.inline_keyboard.flat();
function purchased(app, id, role = 'athlete') {
  app.handle(id, 'start'); app.handle(id, 'checkout');
  const order = app.store.pendingOrder(id);
  app.handle(id, `buy-role:${order.id}:${role}`); app.handle(id, `pay-${role}:${order.id}`);
  return order;
}

test('fixed offsets parse, display and convert across dates', () => {
  for (const [input, zone, date, time, expected] of [
    ['+3','UTC+03:00','2026-12-01',60,'2026-11-30T22:00:00Z'],
    ['UTC+05:30','UTC+05:30','2026-12-01',60,'2026-11-30T19:30:00Z'],
    ['-4','UTC-04:00','2026-12-01',1380,'2026-12-02T03:00:00Z'],
  ]) {
    assert.equal(validZone(input), zone);
    const epoch = instant(date, time, zone);
    assert.equal(epoch, Date.parse(expected));
    assert.equal(local(epoch, zone).date, date); assert.equal(local(epoch, zone).clock, time);
    assert.ok(showDate(epoch, zone));
  }
  for (const invalid of ['+15','-14:01','+03:60','3','UTC+5:3','+1:00x']) assert.equal(validZone(invalid), undefined);
});

test('optional setup preserves settings until confirmation and works for existing purchases', () => {
  const app = createLearningApplication(':memory:', { secret:'fixture', username:'FixtureBot', now: () => Date.parse('2026-12-01T12:00:00Z') });
  try {
    const order = purchased(app, 1);
    const member = app.family.access(1), before = app.profiles.profile(member.id);
    const notice = app.prepareNotice({kind:'payment', recipient:1, data:{order_id:order.id}});
    assert.ok(buttons(notice).some(b=>b.url?.endsWith('?start=go_training')));
    assert.ok(buttons(app.handle(1,'course')).some(b=>b.callback_data==='training'));
    app.handle(1,'training'); app.handle(1,'profile:zone:training');
    const cities = app.handle(1,'profile:zone:training');
    assert.ok(buttons(cities).some(b=>/Москва.*UTC\+03:00/.test(b.text)));
    app.handle(1,'profile:zone:manual'); app.handle(1,'input','+05:30');
    assert.deepEqual(app.profiles.profile(member.id), before);
    app.handle(1,'training');
    assert.deepEqual(app.profiles.profile(member.id), before);
    app.handle(1,'profile:zone:training'); app.handle(1,'profile:zone:manual'); app.handle(1,'input','+05:30'); app.handle(1,'profile:zone:save');
    assert.equal(app.profiles.profile(member.id).zone,'UTC+05:30');
    app.handle(1,'train:add'); app.handle(1,'train:day:1'); app.handle(1,'input','22:30'); app.handle(1,'input','00:15'); app.handle(1,'train:save');
    assert.equal(app.profiles.slots(member.id)[0].end_min,1455);
    assert.match(app.handle(2,'training').text,/доступны/);
    assert.equal(app.prepareNotice({kind:'payment',recipient:2,data:{order_id:order.id}}),undefined);
    app.store.run("UPDATE orders SET status='refunded' WHERE id=?",order.id);
    assert.equal(app.prepareNotice({kind:'payment',recipient:1,data:{order_id:order.id}}),undefined);
  } finally {app.close();}
});

test('fixed offset changes scheduled reminder instants and invalidates old versions', () => {
  const now=Date.parse('2026-12-01T12:00:00Z');
  const media = new Map(learningConfig.lessons.map(({clip}) => [clip, {}]));
  const app=createLearningApplication(':memory:',{secret:'fixture',username:'FixtureBot',enabled:true,now:()=>now,media,config:{lessons:learningConfig.lessons.map((lesson, index) => index ? lesson : {...lesson, practiceType:'training'})}});
  try {
    purchased(app,1); const member=app.family.access(1);
    app.blocks.open(1,'lesson-1'); app.blocks.watch(1,'lesson-1');
    app.reminders.setPreferences(1,{enabled:1});
    app.profiles.saveSlot(1,{weekday:2,start:18*60,end:19*60});
    app.reminders.plan();
    const old=app.store.one("SELECT * FROM outbox WHERE kind='training' AND data LIKE '%before%' LIMIT 1");
    assert.ok(old);
    app.profiles.saveField(1,'zone','+05:30'); app.reminders.plan();
    const latest=app.store.one("SELECT * FROM outbox WHERE kind='training' AND data LIKE '%before%' ORDER BY rowid DESC LIMIT 1");
    assert.equal(latest.due_at,Date.parse('2026-12-01T11:55:00Z'));
    assert.equal(app.reminders.preparation({kind:'training',recipient:1,data:JSON.parse(old.data)}),undefined);
    assert.ok(app.profiles.profile(member.id).version > JSON.parse(old.data).profile_version);
  } finally {app.close();}
});

test('parent and guest cannot open participant settings or receive their CTA', () => {
  const app=createLearningApplication(':memory:',{secret:'fixture',username:'FixtureBot'});
  try {
    const order=purchased(app,1,'parent');
    app.store.observe({id:2});
    const invite=app.family.createInvite(1), request=app.family.request(2,invite.token);
    app.family.verify(1,invite.id,request.code); app.family.confirm(1,request.id,request.version);
    assert.equal(app.family.access(1).role,'parent');
    assert.ok(!buttons(app.prepareNotice({kind:'payment',recipient:1,data:{order_id:order.id}})).some(b=>b.url?.endsWith('?start=go_training')));
    assert.ok(!buttons(app.handle(1,'course')).some(b=>b.callback_data==='training'));
    assert.match(app.handle(1,'training').text,/доступны/);
    assert.ok(buttons(app.handle(2,'course')).some(b=>b.callback_data==='training'));
    assert.match(app.handle(3,'training').text,/доступны/);
  } finally {app.close();}
});
