import test from "node:test";
import assert from "node:assert/strict";
import { openLearningStore } from "../src/learning/store.mjs";
import { createLearningApplication } from "../src/learning/app.mjs";
import { createLearningDialog } from "../src/learning/dialog.mjs";

test("учёт входов, ввод промокода и оплата через обычный диалог", (t) => {
  const store = openLearningStore(":memory:", { secret: "fixture" });
  t.after(() => store.close());
  const flow = createLearningDialog(store, { botId: 1 });
  store.createPromo({ code: "TEAM-26-ZP", campaign: "group-26" });
  flow(55, "start", "src_site", { updateId: 1, user: { first_name: "Ира" } });
  assert.equal(store.account(55).source, "site");
  assert.match(flow(55, "buy").text, /себе или ребёнку/);
  assert.match(flow(55, "buyer").text, /3\s999/);
  flow(55, "promo");
  assert.match(flow(55, "input", "invalid").text, /недействителен/);
  const invoice = flow(55, "input", "TEAM-26-ZP");
  assert.match(invoice.text, /2\s999/);
  const pickParent = invoice.reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data.endsWith(":parent"));
  const pay = flow(55, pickParent.callback_data).reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(flow(56, pay).text, /не найден/);
  assert.match(flow(55, pay, undefined, { updateId: 2 }).text, /Выберите, как проходить курс/);
  assert.match(flow(55, pay, undefined, { updateId: 2 }).text, /уже обработано/);
  assert.equal(store.one("SELECT count(*) n FROM enrollments").n, 1);
  assert.equal(store.one("SELECT campaign FROM orders").campaign, "group-26");
});

test('input outside a form and repeated input do not replace the menu',()=>{
  const app=createLearningApplication(':memory:',{secret:'silent-input'});try{
    app.handle(55,'start');assert.ok(app.handle(55,'input','/skip', {updateId:700}));
    assert.equal(app.handle(55,'input','неизвестный текст',{updateId:701}),undefined);
    assert.equal(app.handle(55,'input','ещё текст',{updateId:702}),undefined);
    assert.equal(app.handle(55,'input','повтор',{updateId:702}),undefined);
    assert.match(app.handle(55,'promo').text,/промокод/i);
    assert.match(app.handle(55,'input','неверный код',{updateId:703}).text,/промокод/i);
  }finally{app.close();}
});

test('welcome and free lesson use emoji without changing menu actions',()=>{
  const app=createLearningApplication(':memory:',{secret:'emoji',media:new Map([['lesson-1',{}]])});try{
    const welcome=app.handle(7,'start');assert.match(welcome.text,/📚 Я создала курс/);assert.match(welcome.text,/👋 Как тебя зовут/);
    const home=app.handle(7,'input','/skip');assert.match(home.text,/⛷️ «Психология в горных лыжах»/);
    assert.ok(home.reply_markup.inline_keyboard.flat().some(b=>b.text==='🎬 Смотреть бесплатный урок'&&b.callback_data==='demo'));
    const video=app.handle(7,'demo');assert.match(video.text,/^🎬 Блок 1\. Интерес и цели\n\nУрок доступен к просмотру!/);
    assert.match(app.handle(7,"demo").text,/^🎬 Бесплатный урок · Блок 1/);
    assert.deepEqual(video.reply_markup.inline_keyboard.flat().map(b=>b.callback_data),['demo_done','start']);
  }finally{app.close();}
});

test('button emoji preserve callback data and compact date and time choices',async()=>{
  const {button,screen}=await import('../src/learning/ui.mjs');
  for(const [text,action,expected] of [['Смотреть бесплатный урок','demo','🎬 Смотреть бесплатный урок'],['Программа','about','📚 Программа курса'],['Проверить оплату','provider-parent:example','🔍 Проверить оплату'],['Назад','start','🔙 Назад'],['▶️ Смотреть видео','video:lesson-1','▶️ Смотреть видео'],['Понедельник','train:day:1','Понедельник'],['Пн 18:00–19:00','train:item:1','Пн 18:00–19:00'],['12:00','time','12:00']]){
    const value=button(text,action);assert.equal(value.text,expected);assert.equal(value.callback_data,action);assert.equal(screen('test',[value]).reply_markup.inline_keyboard[0][0].text,expected);
  }
});
