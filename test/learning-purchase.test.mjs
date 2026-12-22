import assert from "node:assert/strict";
import test from "node:test";
import { createLearningApplication } from "../src/learning/app.mjs";
import { releaseMedia } from "../src/release-media.mjs";

function setup(t, options = {}) {
  let time = Date.UTC(2026, 11, 1);
  const app = createLearningApplication(":memory:", {
    secret: "purchase-fixture", username: "FixtureBot", media: releaseMedia(undefined, true), now: () => time, ...options,
  });
  t.after(() => app.close());
  function visitor(id) {
    let actions = 0;
    app.handle(id, "start");
    let page = app.handle(id, "input", "пропустить");
    const buttons = () => page.reply_markup.inline_keyboard.flat();
    return {
      id,
      get page() { return page; },
      get actions() { return actions; },
      buttons,
      press(route) {
        const found = buttons().find((button) => route.endsWith("*")
          ? button.callback_data?.startsWith(route.slice(0, -1)) : button.callback_data === route);
        assert.ok(found, "На текущем экране ожидается " + route);
        actions++;
        page = app.handle(id, found.callback_data);
        return found.callback_data;
      },
      type(text) {
        actions++;
        page = app.handle(id, "input", text);
      },
      chooseRole(role) {
        const order = app.store.pendingOrder(id);
        return this.press("buy-role:" + order.id + ":" + role);
      },
      command(action) {
        actions++;
        page = app.handle(id, action);
      },
    };
  }
  return { app, visitor, advance: (delta) => { time += delta; } };
}

const routes = [
  ["готов купить со старта", [], 5],
  ["сначала читает программу", ["about"], 6],
  ["смотрит урок и читает следующий шаг", ["demo", "demo_done"], 7],
];

for (const [name, beforeBuy, expected] of routes) {
  test("покупатель " + name, (t) => {
    const { app, visitor } = setup(t);
    const person = visitor(10);
    for (const route of beforeBuy) person.press(route);
    const box = person.buttons().find((item) => item.callback_data === "buy");
    assert.equal(box.text, "🛒 Купить курс");
    assert.equal(box.style, "primary");
    assert.equal(person.buttons().find((item) => item.callback_data === "demo")?.style, undefined);
    person.press("buy");
    assert.match(person.page.text, /^«Психология в горных лыжах»\n\nСтоимость курса — 3\s999 ₽\nС промокодом AMD Sports — 2\s999 ₽[\s\S]*Бессрочный доступ/);
    assert.equal(app.store.pendingOrder(person.id), undefined);
    assert.ok(!person.buttons().some((item) => item.callback_data === "promo" || item.callback_data === "checkout"));
    assert.equal(person.buttons().find((item) => item.callback_data === "payment-options").text, "💳 Оплатить");
    person.press("payment-options");
    assert.equal(app.store.pendingOrder(person.id), undefined);
    assert.deepEqual(person.buttons().slice(0, 2).map(({ text }) => text), ["🎟️ Ввести промокод", "🎟️ Нет промокода"]);
    person.press("checkout");
    assert.equal(app.store.account(person.id).audience, null);
    person.chooseRole("parent");
    const pay = person.press("pay-parent:*");
    assert.equal(person.actions, expected);
    assert.equal(app.store.account(person.id).audience, "adult");
    assert.match(person.page.text, /Выберите, как проходить курс/);
    assert.ok(person.buttons().some(b => b.callback_data === "family-choose:invite"));
    person.press("family-choose:shared");
    app.handle(person.id, pay);
    person.command("start");
    assert.ok(!person.buttons().some((button) => button.callback_data === "buy"));
    assert.equal(app.store.one("SELECT count(*) n FROM payments").n, 1);
  });
}

test("покупатель AMD Sports вводит код после выбора «Есть промокод»", (t) => {
  const { app, visitor } = setup(t);
  app.store.createPromo({ code: "FIXTURE-AMD-CODE", campaign: "test-group" });
  const person = visitor(11);
  person.press("buy");
  person.press("payment-options");
  person.press("promo");
  person.type(" fixture-amd-code ");
  assert.match(person.page.text, /2\s999 ₽/);
  person.chooseRole("parent");
  person.press("pay-parent:*");
  assert.equal(person.actions, 6);
  const order = app.store.one("SELECT amount,campaign FROM orders WHERE status='paid'");
  assert.deepEqual({ ...order }, { amount: 299900, campaign: "test-group" });
});

test("возврат к счёту и опечатка в промокоде сохраняют заказ, новый код пересчитывает цену атомарно", (t) => {
  const { app, visitor } = setup(t);
  app.store.createPromo({ code: "FIXTURE-AMD-CODE", campaign: "test-group" });
  const person = visitor(12);
  person.press("buy");
  person.press("payment-options");
  person.press("checkout");
  const original = app.store.pendingOrder(person.id);
  person.command("start");
  assert.ok(person.buttons().some((button) => button.text === "🛒 Купить курс"));
  person.press("buy");
  assert.equal(app.store.pendingOrder(person.id).id, original.id);
  assert.ok(!person.buttons().some((item) => item.callback_data === "promo"));
  person.press("payment-options");
  person.press("promo");
  person.type("TYPO");
  assert.match(person.page.text, /Можно отправить другой код/);
  assert.equal(app.store.pendingOrder(person.id).id, original.id);
  person.type("FIXTURE-AMD-CODE");
  const discounted = app.store.pendingOrder(person.id);
  assert.equal(discounted.amount, 299900);
  assert.notEqual(discounted.id, original.id);
  assert.equal(app.store.one("SELECT status FROM orders WHERE id=?", original.id).status, "cancelled");
  assert.equal(app.store.one("SELECT count FROM promo_attempts WHERE buyer_id=?", person.id).count, 2);
  assert.match(app.handle(person.id, "pay-parent:" + original.id).text, /уже закрыт/);
  assert.equal(app.store.one("SELECT count(*) n FROM payments").n, 0);
  person.chooseRole("parent");
  person.press("pay-parent:*");
  assert.equal(app.store.one("SELECT count(*) n FROM payments").n, 1);
});

test("счёт с истёкшим сроком ведёт обратно к актуальному предложению", (t) => {
  const { app, visitor, advance } = setup(t);
  const person = visitor(13);
  person.press("buy");
  person.press("payment-options");
  person.press("checkout");
  person.chooseRole("parent");
  advance(app.store.config.orderTtlMs);
  person.press("pay-parent:*");
  assert.match(person.page.text, /уже закрыт/);
  person.press("buy");
  person.press("payment-options");
  assert.ok(person.buttons().some((button) => button.callback_data === "checkout"));
});

test("после промокода можно вернуться к выбору и продолжить по стандартной цене", (t) => {
  const { app, visitor } = setup(t);
  const code = "FIXTURE-AMD-ONE";
  app.store.createPromo({ code, campaign: "test-group" });
  const person = visitor(18);
  person.press("buy");
  person.press("payment-options");
  person.press("promo");
  person.type(code);
  const discount = app.store.pendingOrder(person.id);
  assert.equal(discount.amount, 299900);
  person.press("payment-options");
  person.press("checkout");
  const standard = app.store.pendingOrder(person.id);
  assert.equal(standard.amount, 399900);
  assert.equal(standard.promo_id, null);
  assert.equal(app.store.one("SELECT status FROM orders WHERE id=?", discount.id).status, "cancelled");
  const other = visitor(19);
  other.press("buy");
  other.press("payment-options");
  other.press("promo");
  other.type(code);
  assert.equal(app.store.pendingOrder(other.id).amount, 299900);
  person.chooseRole("parent");
  person.press("pay-parent:*");
  assert.equal(app.store.one("SELECT amount FROM orders WHERE status='paid'").amount, 399900);
});

test("покупка доступна до подтверждения семейной привязки", (t) => {
  const { app, visitor } = setup(t);
  const person = visitor(14);
  // A role selection saved by the old screen.
  app.handle(person.id, "athlete");
  for (const action of ["start", "about", "demo_done", "settings"]) {
    person.command(action);
    assert.ok(person.buttons().some((button) => button.text === "🛒 Купить курс" && button.style === "primary"));
  }
  person.press("buy");
  person.press("payment-options");
  person.press("checkout");
  person.chooseRole("parent");
  person.press("pay-parent:*");
  const invite = app.family.createInvite(person.id);
  const athlete = visitor(15);
  app.handle(athlete.id, "child-start", invite.token);
  for (const action of ["start", "about", "demo_done", "settings"]) {
    athlete.command(action);
    assert.ok(athlete.buttons().some((button) => button.callback_data === "buy"));
  }
  app.handle(athlete.id, "checkout");
  assert.ok(app.store.pendingOrder(athlete.id));
});

test("решивший отложить покупку может вернуться к уроку, выключенная рассылка не обещается", (t) => {
  const { app, visitor } = setup(t);
  const person = visitor(16);
  person.press("buy");
  assert.ok(!person.buttons().some((button) => button.callback_data === "marketing:ask"));
  person.press("decline");
  person.press("decline:later");
  assert.ok(!person.buttons().some((button) => button.callback_data === "marketing:ask"));
  assert.ok(!person.buttons().some((button) => button.callback_data === "buy"));
  assert.equal(person.buttons().find((button) => button.callback_data === "demo").style, undefined);
  assert.match(app.handle(person.id, "marketing:on").text, /недоступны/);
  assert.equal(app.store.account(person.id).marketing, 0);
  person.press("demo");
  assert.ok(person.page.clip);
  assert.equal(app.store.pendingOrder(person.id), undefined);
});

test("пауза скрывает подписку и отклоняет старые кнопки, отписка остаётся", t => {
  const { app, visitor } = setup(t, { enabled: true });
  const person = visitor(17);
  const hidden = page => assert.ok(!page.reply_markup.inline_keyboard.flat().some(b => b.callback_data?.startsWith("marketing:")));
  person.press("buy");
  hidden(person.page);
  person.press("decline");
  person.press("decline:later");
  hidden(person.page);
  app.store.run("UPDATE accounts SET audience='adult' WHERE id=?", person.id);
  hidden(app.handle(person.id,"settings"));
  for (const action of ["marketing:ask","marketing:on","marketing:on:null"]) {
    const view = app.handle(person.id,action);
    assert.equal(view.text,"Напоминания о покупке сейчас недоступны.");
    hidden(view);
    assert.equal(app.store.account(person.id).marketing,0);
  }
  app.store.run("UPDATE accounts SET marketing=1 WHERE id=?",person.id);
  const settings = app.handle(person.id,"settings");
  assert.ok(settings.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==="marketing:off"));
  assert.equal(app.handle(person.id,"marketing:off").text,"Напоминания о покупке отключены.");
  assert.equal(app.store.account(person.id).marketing,0);
  hidden(app.handle(person.id,"settings"));
});
