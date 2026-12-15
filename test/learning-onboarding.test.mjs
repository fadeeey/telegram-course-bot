import test from "node:test";
import assert from "node:assert/strict";
import { createLearningApplication } from "../src/learning/app.mjs";
import { releaseMedia } from "../src/release-media.mjs";

const setup = t => {
  const app = createLearningApplication(":memory:", { secret: "fixture", username: "FixtureBot", media: releaseMedia(undefined, true) });
  t.after(() => app.close());
  return app;
};
const buttons = s => s.reply_markup.inline_keyboard.flat();

test("приветствие сохраняется, имя переживает срок формы и наблюдение Telegram", t => {
  let now = 1000000;
  const app = createLearningApplication(":memory:", { secret: "fixture", username: "FixtureBot", media: releaseMedia(undefined, true), now: () => now });
  t.after(() => app.close());
  const { handle, store } = app;
  const first = handle(1, "start", "src_site", { user: { first_name: "Telegram" } });
  assert.match(first.text, /Привет! Я Нина Соснина/);
  assert.equal(first.persistent, true);
  assert.equal(first.reply_markup, undefined);
  assert.equal(store.account(1).source, "site");
  now += 21 * 60_000;
  assert.match(handle(1, "input", "123").text, /Введите имя/);
  const home = handle(1, "input", "Саша", { user: { first_name: "Другое" } });
  assert.match(home.text, /Приятно познакомиться, Саша!/);
  assert.deepEqual(buttons(home).map(b => b.text), ["🛒 Купить курс", "🎬 Смотреть бесплатный урок", "📚 Программа курса", "📋 Правила курса", "💬 Поддержка"]);
  handle(1, "start", undefined, { user: { first_name: "Иное" } });
  assert.equal(store.one("SELECT address FROM learning_address WHERE account_id=1").address, "Саша");
  assert.doesNotMatch(handle(1, "start").text, /Привет! Я Нина/);
  handle(3, "start"); handle(3, "input", "/skip");
  assert.equal(store.one("SELECT completed FROM learning_address WHERE account_id=3").completed, 1);
});

test("повторный start и course открывают ожидаемые экраны", t => {
  const { handle, store } = setup(t);
  assert.match(handle(40, "start").text, /Как тебя зовут/);
  assert.match(handle(40, "course").text, /Программа/);
  assert.match(handle(41, "start", "src_site").text, /Как тебя зовут/);
  store.pay(40, store.checkout(40, { buyerRole: "athlete" }).id);
  assert.match(handle(40, "start").text, /Главная/);
  assert.match(handle(40, "course").text, /Главная/);
});

test("правила предшествуют платным действиям, повторяется цель и проверяется доступ", t => {
  const app = setup(t), { handle, store } = app;
  handle(10, "start"); handle(10, "onboarding-skip");
  const e = store.pay(10, store.checkout(10, { buyerRole: "athlete" }).id);
  assert.match(handle(10, "video:lesson-1").text, /Как проходить курс/);
  assert.equal(store.one("SELECT count(*) n FROM block_progress").n, 0);
  assert.equal(handle(10, "rules-accept").clip, "lesson-1");
  assert.equal(store.one("SELECT count(*) n FROM learning_rules_acceptance WHERE account_id=10 AND enrollment_id=?", e.id).n, 1);
  assert.match(handle(10, "rules").text, /Как проходить курс/);
  assert.ok(handle(10, "watch:lesson-1").text.includes("домашнее задание"));
  handle(11, "start"); handle(11, "onboarding-skip");
  const e2 = store.pay(11, store.checkout(11, { buyerRole: "athlete" }).id);
  handle(11, "watch:lesson-1");
  assert.equal(store.one("SELECT count(*) n FROM block_progress WHERE enrollment_id=?", e2.id).n, 0);
  store.run("UPDATE orders SET status='refunded' WHERE id=?", e2.order_id);
  assert.match(handle(11, "rules-accept").text, /Доступ изменился/);
  assert.equal(store.one("SELECT count(*) n FROM learning_rules_acceptance WHERE account_id=11").n, 0);
});

test("имя покупателя не становится именем участника и старые кнопки редактируют одно обращение", t => {
  const app = setup(t), { handle, store } = app;
  handle(20, "start"); handle(20, "input", "Родитель");
  const e = store.pay(20, store.checkout(20, { buyerRole: "parent" }).id);
  assert.equal(app.profiles.profile(e.id).name, null);
  handle(20, "profile:preferred"); handle(20, "input", "Саша");
  const profile = app.profiles.profile(e.id);
  assert.equal(profile.name, "Саша"); assert.equal(profile.preferred, "Саша");
  assert.equal(buttons(handle(20, "profile")).filter(b => /Изменить/.test(b.text)).length, 1);
});

test("просмотр правил гостем и принятие на общем аккаунте не подтверждают их за спортсмена", t => {
  const app = setup(t), { handle, store, family } = app;
  handle(30, "start"); handle(30, "onboarding-skip");
  const e = store.pay(30, store.checkout(30, { buyerRole: "parent" }).id);
  handle(31, "rules");
  handle(30, "video:lesson-1"); handle(30, "rules-accept");
  const invite = family.createInvite(30), request = family.request(31, invite.token);
  const verified = family.verify(30, invite.id, request.code);
  family.confirm(30, verified.id, verified.version);
  assert.equal(handle(30, "video:lesson-1").clip, "lesson-1");
  assert.match(handle(31, "video:lesson-1").text, /Как проходить курс/);
  assert.equal(store.one("SELECT count(*) n FROM learning_rules_acceptance WHERE account_id=31 AND enrollment_id=?", e.id).n, 0);
  assert.equal(handle(31, "rules-accept").clip, "lesson-1");
});
