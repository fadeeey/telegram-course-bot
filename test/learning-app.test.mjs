import {buttonLabel} from "../src/learning/ui.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createLearningApplication } from "../src/learning/app.mjs";
import { releaseMedia } from "../src/release-media.mjs";
import { openNavigation, telegramDialog } from "../src/telegram.mjs";
import { day } from "../src/learning/time.mjs";

function setup(t) {
  let now = Date.parse("2026-12-01T12:00:00Z");
  const media = releaseMedia(undefined, true);
  const app = createLearningApplication(":memory:", {
    now: () => now, secret: "fixture", botId: 5, username: "FixtureBot", media, adminIds: new Set([99]),
  });
  t.after(() => app.close());
  return { app, media, advance: (duration) => { now += duration; } };
}

test("помощь после неверного промокода закрывает его форму", (t) => {
  const { app } = setup(t), { handle: flow, store } = app;
  flow(71, "start"); flow(71, "promo");
  assert.match(flow(71, "input", "неверный").text, /Промокод/);
  const attempts = store.one("SELECT count FROM promo_attempts WHERE buyer_id=?", 71).count;
  flow(71, "help");
  assert.equal(flow(71, "input", "Нужна помощь"), undefined);
  assert.equal(store.one("SELECT count FROM promo_attempts WHERE buyer_id=?", 71).count, attempts);
  flow(71, "support-ask");
  assert.match(flow(71, "input", "Нужна помощь").text, /Нужна помощь/);
});

test("помощь из задания возвращает к нему и защищает новые формы от старых кнопок", (t) => {
  const { app } = setup(t), { handle: flow, store } = app;
  const buttons = page => page.reply_markup.inline_keyboard.flat();
  flow(72, "start"); const enrollment = store.pay(72, store.checkout(72, {buyerRole:"athlete"}).id);
  flow(72, "video:lesson-1"); flow(72, "rules-accept"); flow(72, "watch:lesson-1");
  const difficulty = flow(72, "hw:lesson-1:difficulty");
  const help = buttons(difficulty).find(b => b.callback_data.startsWith("support-homework:"));
  const categories = flow(72, help.callback_data);
  assert.ok(buttons(categories).every(b => Buffer.byteLength(b.callback_data) <= 64));
  const back = buttons(categories).find(b => b.callback_data.startsWith("support-back:"));
  assert.match(flow(72, back.callback_data).text, /домашнее задание/);
  const assignment = flow(72, "homework:lesson-1");
  const second = flow(72, buttons(assignment).find(b => b.callback_data.startsWith("support-homework:")).callback_data);
  const category = buttons(second).find(b => b.callback_data.startsWith("support-ask:"));
  const message = flow(72, category.callback_data);
  const cancel = buttons(message).find(b => b.text === "🔙 Назад");
  assert.match(flow(72, cancel.callback_data).text, /Поддержка поможет/);
  assert.match(flow(72, buttons(second).find(b=>b.callback_data.startsWith("support-back:")).callback_data).text, /домашнее задание/);
  flow(72, "profile:name");
  assert.match(flow(72, cancel.callback_data).text, /устарел/);
  assert.match(flow(72, category.callback_data).text, /устарел/);
  assert.equal(store.one("SELECT kind FROM learning_forms WHERE account_id=?", 72).kind, "profile:name");
  const third = flow(72, help.callback_data), oldBack = buttons(third).find(b => b.callback_data.startsWith("support-back:"));
  const saved = JSON.parse(store.one("SELECT data FROM learning_forms WHERE account_id=?", 72).data);
  store.run("UPDATE learning_forms SET data=? WHERE account_id=?", JSON.stringify({...saved, enrollmentId:"another"}), 72);
  assert.match(flow(72, oldBack.callback_data).text, /недоступно/);
  store.run("UPDATE learning_forms SET data=? WHERE account_id=?", JSON.stringify(saved), 72);
  store.run("UPDATE orders SET status='refunded' WHERE id=?", enrollment.order_id);
  assert.doesNotMatch(flow(72, oldBack.callback_data).text, /домашнее задание/);
});

test("старый маршрут срочной помощи возвращает актуальную поддержку и проверяет контекст", (t) => {
  const { app } = setup(t), { handle: flow, store } = app;
  const buttons = page => page.reply_markup.inline_keyboard.flat();
  flow(73, "start"); const enrollment=store.pay(73, store.checkout(73, { buyerRole: "athlete" }).id);
  flow(73, "video:lesson-1"); flow(73, "rules-accept"); flow(73, "watch:lesson-1");
  const categories=flow(73, "support-homework:lesson-1");
  assert.equal(buttons(categories).filter(b=>b.callback_data.startsWith("support-ask")).length,1);
  assert.ok(!buttons(categories).some(b=>b.callback_data.startsWith("support-urgent")));
  const back=buttons(categories).find(b=>b.callback_data.startsWith("support-back:"));
  const old="support-urgent:"+back.callback_data.split(":")[1];
  const current=flow(73,old); assert.match(current.text,/Поддержка поможет/);
  assert.ok(buttons(current).some(b=>b.callback_data===back.callback_data));
  const ask=buttons(current).find(b=>b.callback_data.startsWith("support-ask:"));
  const form=flow(73,ask.callback_data); assert.match(flow(73,buttons(form).find(b=>b.text==="🔙 Назад").callback_data).text,/Поддержка поможет/);
  flow(73,"profile:name"); assert.match(flow(73,old).text,/устарел/);
  assert.equal(store.one("SELECT kind FROM learning_forms WHERE account_id=?",73).kind,"profile:name");
  const next=flow(73,"support-homework:lesson-1"); const token=buttons(next).find(b=>b.callback_data.startsWith("support-back:")).callback_data.split(":")[1];
  store.run("UPDATE orders SET status='refunded' WHERE id=?",enrollment.order_id);
  assert.doesNotMatch(flow(73,"support-urgent:"+token).text,/Поддержка поможет/);
  const ordinary=flow(73,"support-urgent");assert.match(ordinary.text,/Поддержка поможет/);
  assert.ok(!buttons(ordinary).some(b=>b.callback_data.startsWith("support-urgent")));
});

test("совместный сценарий от регистрации и скидки до родительской библиотеки и ответа админа", async (t) => {
  const { app, advance } = setup(t);
  const { handle: flow, store } = app;
  flow(10, "start", "src_site", { user: { first_name: "Родитель" }, updateId: 1 });
  const campaign = "youth-team";
  store.createPromo({ code: "AMD-LOCAL", campaign });
  flow(10, "buyer");
  flow(10, "promo");
  const invoice = flow(10, "input", "AMD-LOCAL");
  const pickParent = invoice.reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data.endsWith(":parent"));
  const ready = flow(10, pickParent.callback_data);
  flow(10, ready.reply_markup.inline_keyboard[0][0].callback_data);
  flow(10, "family-choose:shared");
  flow(10, "profile:name");
  flow(10, "input", "Саша");
  assert.match(flow(10, "block:lesson-6").text, /Закрыт|закрыт/);
  const invite = app.family.createInvite(10);
  const pending = flow(20, "child-start", invite.token, { user: { first_name: "Саша" }, updateId: 2 });
  const code = /\b\d{6}\b/.exec(pending.text)[0];
  flow(10, "family-code:" + invite.id);
  const confirmation = flow(10, "input", code);
  flow(10, confirmation.reply_markup.inline_keyboard[0][0].callback_data);
  assert.equal(flow(10, "video:lesson-6").clip, "lesson-6");
  assert.equal(flow(10, "video:lesson-6").restricted, true);
  assert.match(flow(20, "profile").text, /Саша/);
  assert.equal(flow(20, "video:lesson-6").clip, undefined);
  flow(20, "video:lesson-1");
  assert.equal(flow(20, "rules-accept").clip, "lesson-1");
  flow(20, "watch:lesson-1");
  flow(20, "hw:lesson-1:partial");
  assert.match(flow(20, "finish:lesson-1").text, /подтвердите/);
  flow(20, "hw:lesson-1:done");
  flow(20, "finish:lesson-1");
  advance(7 * day);
  assert.equal(flow(20, "video:lesson-2").clip, "lesson-2");
  const conversation = app.support.create(20, "general", "Где посмотреть доступное видео?");
  assert.throws(() => app.support.ticket(10, conversation.id), /Нет доступа/);
  const draft = app.support.preview(99, conversation.id, "Видео находится в разделе «Мой курс».");
  app.support.reply(99, draft.id);
  const sent = [];
  await app.outbox.tick(async (_method, fields) => { sent.push(fields); return { message_id: sent.length }; },
    (job) => job.kind === "reply" ? app.support.preparation(job) : app.reminders.preparation(job));
  assert.equal(sent.filter(({ text }) => text.includes("Поддержка ответила")).length, 1);
  assert.ok(sent.every(({ chat_id }) => chat_id === 20));
  assert.deepEqual(app.audience.summary().byCampaign.map((row) => ({ ...row })),
    [{ category: "amd", campaign, invoices: 1, paid: 1, revenue: 299900 }]);
});

test("спортсмен покупает себе и подключает родителя с отдельным набором прав", async (t) => {
  const { app, advance } = setup(t);
  const { handle: flow, store } = app;
  const buttons = (page) => page.reply_markup.inline_keyboard.flat();
  flow(41, "start", undefined, { user: { first_name: "Саша" } });
  flow(41, "buy");
  flow(41, "payment-options");
  const roles = flow(41, "checkout");
  assert.match(roles.text, /Для кого вы покупаете курс/);
  const [parent, role] = buttons(roles);
  assert.equal(parent.text, "👤 Я родитель, покупаю ребёнку");
  assert.equal(role.text, "🏃 Я спортсмен, покупаю себе");
  assert.equal(role.style, undefined);
  const order = store.pendingOrder(41);
  assert.match(flow(41, "pay-athlete:" + order.id).text, /Выберите/);
  assert.match(flow(41, "pay-adult:" + order.id).text, /Для кого/);
  assert.equal(store.one("SELECT count(*) n FROM payments").n, 0);
  const confirm = flow(41, role.callback_data);
  assert.match(confirm.text, /Роль вашего аккаунта: Спортсмен/);
  const paid = flow(41, buttons(confirm)[0].callback_data);
  assert.ok(buttons(paid).some(({ callback_data }) => callback_data === "family:purchase"));
  assert.equal(app.family.access(41).role, "athlete");
  assert.equal(store.account(41).audience, "athlete");
  assert.ok(!buttons(flow(41, "start")).some(({ callback_data }) => callback_data === "buy"));
  flow(41, "profile:name");
  flow(41, "input", "Саша");
  flow(41, "video:lesson-1");
  assert.equal(flow(41, "rules-accept").clip, "lesson-1");
  flow(41, "watch:lesson-1");
  flow(41, "hw:lesson-1:done");
  flow(41, "finish:lesson-1");
  const ticket = app.support.create(41, "general", "Личное сообщение");
  const family = flow(41, "family");
  const link = flow(41, buttons(family).find(({ callback_data }) => callback_data === "family-new").callback_data);
  const token = /child_([A-Za-z0-9_-]{32})/.exec(link.text)[1];
  const pending = flow(42, "child-start", token, { user: { first_name: "Анна" } });
  assert.match(pending.text, /Приглашение для родителя/);
  const code = /\b\d{6}\b/.exec(pending.text)[0];
  flow(41, buttons(link).find(({ callback_data }) => callback_data.startsWith("family-code:")).callback_data);
  const consent = flow(41, "input", code);
  assert.match(consent.text, /Анна[\s\S]*Telegram ID: 42[\s\S]*роль: родитель/i);
  flow(41, buttons(consent)[0].callback_data);
  assert.equal(app.family.access(41).role, "athlete");
  assert.equal(app.family.access(42).role, "parent");
  assert.equal(app.family.access(42).id, app.family.access(41).id);
  assert.match(flow(42, "course").text, /Библиотека родителя[\s\S]*закрыты/);
  assert.match(flow(42, "family").text, /Вы подключены как родитель/);
  assert.equal(flow(42, "video:lesson-6").clip, "lesson-6");
  assert.equal(flow(41, "video:lesson-6").clip, undefined);
  assert.ok(!buttons(flow(42, "video:lesson-6")).some(({ callback_data }) => /^(?:watch:|habits$|profile$)/.test(callback_data)));
  assert.match(flow(42, "profile").text, /доступны на аккаунте/);
  assert.match(flow(42, "hw:lesson-6:done").text, /только для чтения/);
  assert.throws(() => app.support.ticket(42, ticket.id), /Нет доступа/);
  assert.equal(store.one("SELECT count(*) n FROM payments").n, 1);
  assert.equal(store.one("SELECT count(*) n FROM participants").n, 1);
  advance(7 * day);
  const sent = [];
  await app.outbox.tick(async (_method, fields) => { sent.push(fields); return { message_id: 5 }; }, app.reminders.preparation);
  assert.deepEqual(sent.map(fields => fields.chat_id), [41, 41]);
  assert.ok(sent.some(fields => /Блок 2/.test(fields.text)));
  assert.ok(sent.some(fields => /расписание тренировок/.test(fields.text)));
  const deletion = app.support.requestDeletion(42);
  app.support.resolveDeletion(99, deletion.id);
  app.support.erase(99, deletion.id);
  assert.equal(app.family.access(42), undefined);
  assert.equal(app.family.access(41).role, "athlete");
  assert.equal(app.profiles.profile(app.family.access(41).id).name, "Саша");
  assert.equal(app.blocks.overview(41).completed, 1);
});

test("роль в счёте можно исправить до оплаты, а старая кнопка подтверждения её не меняет", (t) => {
  const { app } = setup(t);
  const { handle: flow, store } = app;
  flow(51, "start");
  flow(51, "checkout");
  const id = store.pendingOrder(51).id;
  assert.match(flow(52, "buy-role:" + id + ":parent").text, /закрыт/);
  assert.equal(store.pendingOrder(51).buyer_role, null);
  flow(51, "buy-role:" + id + ":parent");
  const changed = flow(51, "buy-role:" + id);
  assert.match(changed.text, /Для кого/);
  flow(51, "buy-role:" + id + ":athlete");
  assert.match(flow(51, "pay-parent:" + id).text, /Роль для этого заказа изменилась/);
  assert.equal(store.one("SELECT count(*) n FROM payments").n, 0);
  assert.match(flow(51, "pay-athlete:" + id).text, /Спортсмен/);
  assert.match(flow(51, "pay-parent:" + id).text, /Спортсмен/);
  assert.equal(app.family.access(51).role, "athlete");
  assert.equal(store.one("SELECT count(*) n FROM payments").n, 1);
});

test("Telegram отклоняет показ платного видео из незащищённой карточки", async (t) => {
  const { app, media } = setup(t);
  const { store } = app;
  store.observe({ id: 10 });
  store.pay(10, store.checkout(10, { buyerRole: "parent" }).id);
  app.handle(10, "video:lesson-1");
  app.handle(10, "rules-accept");
  const navigation = openNavigation(":memory:", 5);
  t.after(() => navigation.close());
  navigation.set(10, 123);
  const methods = [];
  const handle = telegramDialog(async (method) => {
    methods.push(method);
    return method === "sendMessage" ? { message_id: 124 } : true;
  }, "FixtureBot", new Blob(), navigation, { courseFlow: app.handle, learning: true, release: true, media });
  await handle({ update_id: 5, callback_query: { from: { id: 10 }, id: "x", data: "video:lesson-1",
    message: { chat: { id: 10, type: "private" }, message_id: 123, has_protected_content: false } } });
  assert.equal(methods.includes("editMessageMedia"), false);
  assert.ok(methods.includes("sendMessage"));
});

test("длинные обращения читаются постранично, запрос удаления гасит будущую доставку", async (t) => {
  const { app, advance } = setup(t);
  const { store } = app;
  store.observe({ id: 55, name: "Имя для удаления" });
  const member = store.pay(55, store.checkout(55, { buyerRole: "parent" }).id);
  const ticket = app.support.create(55, "general", "а".repeat(3500));
  app.support.followup(55, ticket.id, "б".repeat(3500));
  const last = app.handle(55, "support-ticket:" + ticket.id);
  assert.match(last.text, /2\/2/);
  assert.ok(last.text.length < 4096);
  assert.match(app.handle(55, "support-page:" + ticket.id + ":0").text, /1\/2/);
  const deletion = app.support.requestDeletion(55);
  app.blocks.open(55, "lesson-1");
  app.blocks.watch(55, "lesson-1");
  app.blocks.homework(55, "lesson-1", "done");
  app.blocks.finish(55, "lesson-1");
  advance(7 * day);
  await app.outbox.tick(() => assert.fail("Не должно быть доставки после запроса"), app.reminders.preparation);
  assert.equal(store.one("SELECT status FROM outbox").status, "cancelled");
  app.support.resolveDeletion(99, deletion.id);
  app.support.erase(99, deletion.id);
  assert.equal(store.account(55).name, null);
  assert.ok(store.account(55).deleted_at);
  assert.equal(app.family.access(55), undefined);
  assert.equal(store.one("SELECT count(*) n FROM ticket_messages").n, 0);
  assert.equal(store.one("SELECT count(*) n FROM block_progress WHERE enrollment_id=?", member.id).n, 0);
  assert.equal(store.one("SELECT count(*) n FROM payments").n, 1);
  assert.match(app.handle(55, "start", undefined, { user: { first_name: "Восстановилось" } }).text, /удалены/);
  assert.equal(store.account(55).name, null);
});

test("вложенные настройки и форма поддержки возвращаются без изменений данных", (t) => {
  const {app}=setup(t), flow=app.handle, buttons=p=>p.reply_markup.inline_keyboard.flat(), back=p=>buttons(p).find(b=>b.text==='🔙 Назад');
  flow(88,'start');storePay();
  function storePay(){app.store.pay(88,app.store.checkout(88,{buyerRole:'athlete'}).id);}
  for(const action of ['profile','training','preferences','family']) {
    const page=flow(88,action); assert.equal(back(page)?.callback_data,'settings', action);
    assert.match(flow(88,back(page).callback_data).text,/Настройки/);
  }
  assert.equal(back(flow(88,'training:profile')).callback_data,'profile');
  let page=flow(88,'train:add');assert.equal(back(page).callback_data,'train:back');
  page=flow(88,'train:day:1');assert.match(flow(88,back(page).callback_data).text,/В какой день/);
  flow(88,'train:day:1');page=flow(88,'input','17:30');assert.match(flow(88,back(page).callback_data).text,/начинается/);
  flow(88,'input','17:30');page=flow(88,'train:end:skip');assert.match(flow(88,back(page).callback_data).text,/заканчивается/);
  assert.equal(app.store.one('SELECT count(*) n FROM training_slots').n,0);
  const reasons=flow(89,'start');void reasons;const declines=flow(89,'decline');assert.equal(back(declines).callback_data,'buy');
  assert.equal(app.store.one('SELECT count(*) n FROM decline_reasons').n,0);
});

test('история и данные из поддержки задания возвращают контекст и отклоняют старые кнопки', t => {
  const {app}=setup(t), {handle:flow,store}=app, flat=p=>p.reply_markup.inline_keyboard.flat(), press=(p,label)=>flow(91,flat(p).find(b=>b.text===buttonLabel(label)).callback_data);
  flow(91,'start'); const enrollment=store.pay(91,store.checkout(91,{buyerRole:'athlete'}).id);
  flow(91,'video:lesson-1');flow(91,'rules-accept');flow(91,'watch:lesson-1');
  const ticket=app.support.create(91,'general','Первое сообщение');app.support.followup(91,ticket.id,'Второе сообщение');
  const help=flow(91,'support-homework:lesson-1');const list=press(help,'Мои обращения');
  const card=flow(91,flat(list).find(b=>b.callback_data.startsWith('support-c:')).callback_data);
  const more=press(card,'Продолжить диалог');assert.match(press(more,'Назад').text,/Второе сообщение/);
  const previous=press(card,'Предыдущая');assert.match(previous.text,/Первое сообщение/);
  const listBack=press(previous,'Назад');assert.match(listBack.text,/Мои обращения/);
  const helpBack=press(listBack,'Назад');assert.match(helpBack.text,/Поддержка поможет/);
  const privacy=press(helpBack,'Данные и удаление'), confirm=press(privacy,'Запросить удаление данных');
  assert.match(press(confirm,'Назад').text,/Можно зарегистрировать/);
  assert.equal(store.one('SELECT count(*) n FROM deletion_requests').n,0);
  const helpAgain=press(privacy,'Назад');assert.match(press(helpAgain,'Назад').text,/домашнее задание/);
  const again=flow(91,'support-homework:lesson-1'), old=flat(again).find(b=>b.text==='💬 Мои обращения').callback_data;
  flow(91,'profile:name');assert.match(flow(91,old).text,/устарел/);assert.match(flow(91,flat(confirm).find(b=>b.text==='✅ Подтвердить запрос').callback_data).text,/устарел/);assert.equal(store.one('SELECT count(*) n FROM deletion_requests').n,0);
  assert.equal(store.one('SELECT kind FROM learning_forms WHERE account_id=?',91).kind,'profile:name');
  const fresh=flow(91,'support-homework:lesson-1'), revoked=flat(fresh).find(b=>b.text==='🗑️ Данные и удаление').callback_data;
  store.run("UPDATE orders SET status='refunded' WHERE id=?",enrollment.order_id);
  assert.doesNotMatch(flow(91,revoked).text,/Можно зарегистрировать/);
  for(const p of [help,list,card,previous,listBack,helpBack,privacy,confirm,helpAgain]) for(const b of flat(p))assert.ok(Buffer.byteLength(b.callback_data)<=64);
});

test('карточка тренировки возвращает исходную страницу и безопасно ограничивает её после удаления', t=>{
  const {app}=setup(t),{handle:flow,store}=app,flat=p=>p.reply_markup.inline_keyboard.flat();
  flow(92,'start');store.pay(92,store.checkout(92,{buyerRole:'athlete'}).id);
  for(let i=0;i<11;i++)app.profiles.saveSlot(92,{weekday:1,start:600+i,end:null});
  const second=flow(92,'train:page:1'),item=flat(second).find(b=>b.callback_data.startsWith('train:item:'));
  const card=flow(92,item.callback_data),back=flat(card).find(b=>b.text==='🔙 Назад');assert.equal(back.callback_data,'train:page:1:s');
  assert.ok(flat(flow(92,back.callback_data)).some(b=>b.callback_data===item.callback_data));
  const slotId=item.callback_data.split(':')[2];app.profiles.removeSlot(92,slotId);
  const fallback=flow(92,back.callback_data);assert.match(fallback.text,/Расписание тренировок/);assert.equal(flat(fallback).filter(b=>b.callback_data.startsWith('train:item:')).length,10);assert.match(flow(92,item.callback_data).text,/Расписание тренировок/);
});

test('имя покупателя и имя спортсмена независимы, выход в настройки закрывает форму',t=>{
 const {app}=setup(t),flow=app.handle,flat=s=>s.reply_markup.inline_keyboard.flat(),id=93;
 flow(id,'start');flow(id,'input','Родитель');const member=app.store.pay(id,app.store.checkout(id,{buyerRole:'parent'}).id);
 assert.match(flow(id,'account-name').text,/Как обращаться к вам/);flow(id,'input','Анна');assert.equal(app.profiles.profile(member.id).name,null);
 assert.match(flow(id,'profile:name').text,/имя используется в напоминаниях/);flow(id,'input','Саша');
 flow(id,'account-name');flow(id,'input','Мария');assert.equal(app.profiles.profile(member.id).name,'Саша');
 const schedule=flow(id,'training:profile'),add=flat(schedule).find(b=>b.text==='📅 Добавить тренировку');flow(id,add.callback_data);flow(id,'train:day:1');
 flow(id,'settings');assert.equal(flow(id,'input','10:00'),undefined);assert.equal(app.profiles.slots(member.id).length,0);
});

test('расписание из профиля сохраняет страницу и источник при добавлении и редактировании',t=>{
 const {app}=setup(t),flow=app.handle,flat=s=>s.reply_markup.inline_keyboard.flat(),back=s=>flat(s).find(b=>b.text==='🔙 Назад'),id=94;
 flow(id,'start');app.store.pay(id,app.store.checkout(id,{buyerRole:'athlete'}).id);for(let i=0;i<11;i++)app.profiles.saveSlot(id,{weekday:1,start:600+i,end:null});
 let page=flow(id,'training:profile');page=flow(id,flat(page).find(b=>b.text==='➡️ Следующая').callback_data);
 let form=flow(id,flat(page).find(b=>b.text==='📅 Добавить тренировку').callback_data);page=flow(id,back(form).callback_data);
 assert.equal(back(page).callback_data,'profile');assert.ok(flat(page).some(b=>b.text==='🔙 Предыдущая'));
 const card=flow(id,flat(page).find(b=>b.callback_data.startsWith('train:item:')).callback_data);
 form=flow(id,flat(card).find(b=>b.text==='⚙️ Изменить').callback_data);const restored=flow(id,back(form).callback_data);
 page=flow(id,back(restored).callback_data);assert.equal(back(page).callback_data,'profile');assert.ok(flat(page).some(b=>b.text==='🔙 Предыдущая'));
});

test('ошибку и истечение семейного кода можно закрыть без отзыва ссылки и ввести свежий код',t=>{
 const {app,advance}=setup(t),flow=app.handle,flat=s=>s.reply_markup.inline_keyboard.flat(),id=95;
 flow(id,'start');app.store.pay(id,app.store.checkout(id,{buyerRole:'parent'}).id);flow(96,'start');
 const invite=app.family.createInvite(id),request=app.family.request(96,invite.token);flow(id,'family-code:'+invite.id);
 const invalid=flow(id,'input','not-a-code');assert.equal(flat(invalid).find(b=>b.text==='🔙 Назад').callback_data,'family');flow(id,'family');
 assert.equal(app.store.one('SELECT kind FROM learning_forms WHERE account_id=?',id),undefined);assert.equal(app.store.one('SELECT status FROM family_invites WHERE id=?',invite.id).status,'open');
 advance(600000);flow(id,'family-code:'+invite.id);const expired=flow(id,'input',request.code);assert.match(expired.text,/Код истёк/);flow(id,flat(expired).find(b=>b.text==='🔙 Назад').callback_data);
 const fresh=app.family.reissue(96,request.id);flow(id,'family-code:'+invite.id);assert.match(flow(id,'input',fresh.code).text,/Подключить аккаунт/);
});

test('staging simulated checkout clearly labels the confirmation and access as test only', async () => {
  const { createLearningApplication } = await import('../src/learning/app.mjs');
  const app = createLearningApplication(':memory:', { secret: 'fixture', botId: 1, simulatedPayment: true });
  try {
    await app.handle(989, 'start'); await app.handle(989, 'checkout'); const order = app.store.pendingOrder(989);
    const checkout = await app.handle(989, 'buy-role:' + order.id + ':parent');
    assert.match(checkout.text, /тестов/i); assert.ok(checkout.reply_markup.inline_keyboard.flat().some(b => /тестов/i.test(b.text) && /^pay-parent:/.test(b.callback_data)));
    const paid = await app.handle(989, 'pay-parent:' + order.id); assert.match(paid.text, /тестов/i);
    assert.equal(app.store.one('SELECT status FROM orders WHERE id=?', order.id).status, 'paid');
    const notice = app.prepareNotice({ kind: 'payment', recipient: 989, data: { order_id: order.id } }); assert.match(notice.text, /тестов/i);
    assert.match((await app.handle(989, 'my-order')).text, /тестов/i);
    assert.match((await app.handle(989, 'receipts')).text, /тестов/i);
  } finally { app.close(); }
});
