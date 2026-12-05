import test from "node:test";
import assert from "node:assert/strict";
import { openLearningStore } from "../src/learning/store.mjs";
import { createFamily } from "../src/learning/family.mjs";
import { createProfiles } from "../src/learning/profile.mjs";
import { createBlocks } from "../src/learning/blocks.mjs";
import { createOutbox } from "../src/learning/outbox.mjs";
import { createReminders } from "../src/learning/reminders.mjs";
import { day } from "../src/learning/time.mjs";

function setup(t) {
  let now = Date.parse("2026-12-01T15:05:00Z");
  const store = openLearningStore(":memory:", { secret: "fixture", now: () => now });
  t.after(() => store.close());
  const outbox = createOutbox(store);
  const family = createFamily(store, { username: "FixtureBot" });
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

test("привычка учитывает одну отметку, а объединённый лимит пропускает одно напоминание в сутки", async (t) => {
  const { store, reminders, sent, send, advance } = setup(t);
  const habit = reminders.putHabit(1, "lesson-1", "daily");
  reminders.setPreferences(1, { enabled: 1 });
  assert.equal(reminders.putHabit(1, "lesson-1", "daily").id, habit.id);
  reminders.mark(1, habit.id, "skip");
  reminders.mark(1, habit.id, "done");
  reminders.mark(1, habit.id, "done");
  assert.equal(store.one("SELECT count(*) n FROM habit_checks").n, 1);
  reminders.plan();
  await send();
  assert.equal(sent.length, 0);
  advance(day);
  reminders.plan();
  await send();
  assert.equal(sent.length, 1);
  reminders.plan();
  await send();
  assert.equal(sent.length, 1);
  const nextMorning = reminders.quietUntil(Date.parse("2026-12-02T19:00:00Z"), "Europe/Moscow", reminders.preferences(1));
  assert.equal(nextMorning, Date.parse("2026-12-03T06:00:00Z"));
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
});

test('старые привычки сохраняются, но callbacks и ожидающие уведомления их не показывают', (t)=>{const {store,reminders}=setup(t);const h=reminders.putHabit(1,'lesson-1','daily');reminders.mark(1,h.id,'done');reminders.setPreferences(1,{enabled:1});reminders.plan();assert.equal(store.one("SELECT count(*) n FROM outbox WHERE kind='habit'").n,0);assert.equal(reminders.preparation({kind:'habit',recipient:1,data:{enrollment_id:h.enrollment_id,profile_version:1,habit:h.id}}),undefined);const view=reminders.handle({id:1,action:'habit:done:'+h.id});assert.match(view.text,/Главная/);assert.equal(store.one('SELECT count(*) n FROM habit_checks').n,1);const prefs=reminders.handle({id:1,action:'preferences'});assert.ok(!prefs.reply_markup.inline_keyboard.flat().some(b=>b.text.includes('Привычки')));});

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
  assert.match(sent[0].text, /Блок 2 открыт/);
});
