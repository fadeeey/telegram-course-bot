import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { paykeeperClient } from "../src/paykeeper.mjs";
import { releaseMedia } from "../src/release-media.mjs";
import { createSandboxApp } from "../src/sandbox-server.mjs";
import { openNavigation, sandboxRequest, telegramDialog } from "../src/telegram.mjs";

const secret = "fixture-only";
const key = "b".repeat(64);
const username = "MyCourseRoomBot";
const media = releaseMedia(undefined, true);

function testTerminal() {
  const bills = new Map();
  const operations = new Map();
  const terminal = "https://example.server.paykeeper.ru";
  const control = { bills, operations, lostResponse: false, count: 0 };
  control.client = paykeeperClient({ terminal, login: "login", password: "password", botUsername: username }, async (url, options) => {
    assert.equal(url.origin, terminal);
    assert.equal(options.headers.authorization, "Basic bG9naW46cGFzc3dvcmQ=");
    assert.equal(options.redirect, "error");
    switch (url.pathname) {
      case "/info/settings/token/": return Response.json({ token: "test-token" });
      case "/change/invoice/preview/": {
        const fields = Object.fromEntries(options.body);
        assert.equal(fields.token, "test-token");
        assert.equal(fields.pay_amount, "2999.00");
        assert.match(fields.expiry, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        assert.equal(JSON.parse(fields.service_name).user_result_callback, "https://t.me/MyCourseRoomBot?start=payment");
        const id = String(++control.count);
        const { orderid, clientid, pay_amount } = fields;
        bills.set(id, { id, orderid, clientid, pay_amount, status: "created", paymentid: null });
        if (control.lostResponse) throw new Error("test timeout after issue");
        return Response.json({ invoice_id: id, invoice_url: terminal + "/bill/" + id });
      }
      case "/info/invoice/byid/": return Response.json([bills.get(url.searchParams.get("id"))]);
      case "/info/invoice/search/": return Response.json([...bills.values()].filter((bill) => bill.orderid === url.searchParams.get("query")));
      case "/info/payments/search/": return Response.json([...operations.values()].filter((payment) => payment.orderid === url.searchParams.get("query")));
      case "/info/payments/byid/": return Response.json([operations.get(url.searchParams.get("id"))]);
      default: assert.fail("unexpected PayKeeper route");
    }
  });
  control.operation = (billId, id, status) => {
    const bill = bills.get(billId);
    const payment = { id, status, orderid: bill.orderid, clientid: bill.clientid, pay_amount: bill.pay_amount, refund_amount: "0.00" };
    operations.set(id, payment);
    if (["obtained", "success", "stuck"].includes(status)) Object.assign(bill, { status: "paid", paymentid: id });
    return payment;
  };
  return control;
}

async function start(provider, { dbPath = ":memory:", now } = {}) {
  const app = createSandboxApp({ dbPath, key, secret, client: provider.client, username, media, price: 299900, now });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const url = "http://127.0.0.1:" + app.address().port;
  const request = sandboxRequest(url, key);
  return {
    request, url,
    screen: (chat, action, input) => request("screen", { chat, action, input }),
    notice: (form) => fetch(url + "/payments/paykeeper/notify", { method: "POST", body: form }),
    async stop() { if (app.listening) await new Promise((resolve) => app.close(resolve)); },
  };
}

function notice(payment, invoiceId, changes = {}) {
  const event = { id: payment.id, orderid: payment.orderid, clientid: payment.clientid, sum: payment.pay_amount, invoice_id: invoiceId, ...changes };
  const signature = createHash("md5").update(event.id + event.sum + event.clientid + event.orderid + secret).digest("hex");
  return new URLSearchParams({ ...event, key: signature });
}

const buttons = (screen) => screen.reply_markup.inline_keyboard.flat();

test("sandbox открывает шесть глав только после подписанного события и подтверждённого списания", async (t) => {
  const provider = testTerminal();
  const sandbox = await start(provider);
  t.after(() => sandbox.stop());
  const adult = 42, child = 88, stranger = 99;
  assert.equal((await fetch(sandbox.url + "/internal/screen", { method: "POST" })).status, 403);
  assert.match((await sandbox.screen(adult, "start")).text, /Нины Сосниной/);
  assert.equal((await sandbox.screen(stranger, "demo")).clip, "lesson-1");
  assert.match((await sandbox.screen(stranger, "practice:lesson-1")).text, /ближайшую тренировку/);
  assert.equal((await sandbox.screen(stranger, "lesson:lesson-2")).clip, undefined);
  assert.equal((await sandbox.screen(adult, "test-pay")).clip, undefined);
  assert.match((await sandbox.screen(adult, "buy")).text, /2\s999 ₽/);
  await Promise.all([sandbox.screen(adult, "paykeeper-issue"), sandbox.screen(adult, "paykeeper-issue")]);
  const issued = await sandbox.screen(adult, "paykeeper-issue");
  const order = /Заказ № ([-\w]+)\./.exec(issued.text)[1];
  assert.equal(provider.count, 1);
  assert.ok(buttons(issued).some(({ url }) => url === "https://example.server.paykeeper.ru/bill/1"));
  const pending = provider.operation("1", "401", "pending");
  const fake = notice(pending, "1");
  fake.set("key", "0".repeat(32));
  assert.equal((await sandbox.notice(fake)).status, 403);
  assert.equal((await sandbox.notice(notice(pending, "1", { sum: "2990.00" }))).status, 409);
  assert.equal((await sandbox.notice(notice(pending, "1"))).status, 409);
  assert.deepEqual(await sandbox.request("pending-notifications"), []);
  assert.equal((await sandbox.screen(adult, "lesson:lesson-2")).clip, undefined);

  const captured = provider.operation("1", "401", "obtained");
  const replies = await Promise.all([sandbox.notice(notice(captured, "1")), sandbox.notice(notice(captured, "1"))]);
  for (const response of replies) {
    assert.equal(response.status, 200);
    assert.match(await response.text(), /^OK [a-f0-9]{32}$/);
  }
  assert.deepEqual(await sandbox.request("pending-notifications"), [{ order_id: order, account_id: "tg:42" }]);
  await sandbox.request("ack-notification", { order });
  assert.deepEqual(await sandbox.request("pending-notifications"), []);
  const granted = await sandbox.screen(adult, "course");
  assert.equal(buttons(granted).filter(({ callback_data }) => callback_data?.startsWith("lesson:")).length, 7);
  assert.match((await sandbox.screen(adult, "lesson:lesson-6")).text, /Поддержка рядом/);
  assert.equal((await sandbox.screen(adult, "lesson:lesson-6")).restricted, true);
  assert.equal((await sandbox.screen(stranger, "practice:lesson-6")).clip, undefined);
  assert.doesNotMatch((await sandbox.screen(stranger, "practice:lesson-6")).text, /Составь одну просьбу/);

  const invitation = buttons(await sandbox.screen(adult, "invite")).find((button) => button.copy_text).copy_text.text;
  const token = new URL(invitation).searchParams.get("start").slice(6);
  const code = buttons(await sandbox.screen(child, "child-start", token)).find((button) => button.copy_text).copy_text.text;
  assert.equal((await sandbox.screen(child, "lesson:lesson-2")).clip, undefined);
  await sandbox.screen(adult, "confirm-child", code);
  await sandbox.screen(child, "done:lesson-6");
  assert.match((await sandbox.screen(child, "course")).text, /1 из 6/);
  assert.match((await sandbox.screen(adult, "course")).text, /0 из 6/);
  assert.match((await sandbox.screen(adult, "invite")).text, /уже привязан/);

  provider.operation("1", "401", "refunded");
  assert.match((await sandbox.screen(adult, "paykeeper-refresh")).text, /Доступ закрыт/);
  assert.equal((await sandbox.notice(notice(captured, "1"))).status, 200);
  assert.equal((await sandbox.screen(child, "lesson:lesson-2")).clip, undefined);
});

test("sandbox восстанавливает потерянный ответ и повторяет счёт после сверенной отмены", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "paykeeper-sandbox-"));
  const dbPath = join(directory, "course.sqlite");
  const provider = testTerminal();
  let now = Date.now();
  let sandbox = await start(provider, { dbPath, now: () => now });
  t.after(async () => { await sandbox.stop(); rmSync(directory, { recursive: true, force: true }); });
  provider.lostResponse = true;
  assert.match((await sandbox.screen(42, "paykeeper-issue")).text, /Уточняем состояние/);
  await sandbox.stop();
  provider.lostResponse = false;
  sandbox = await start(provider, { dbPath, now: () => now });
  assert.ok(buttons(await sandbox.screen(42, "paykeeper-refresh")).find(({ url }) => url?.endsWith("/bill/1")));
  assert.equal(provider.count, 1);
  now += 31 * 60_000;
  provider.bills.get("1").status = "expired";
  provider.operation("1", "501", "pending");
  assert.match((await sandbox.screen(42, "paykeeper-refresh")).text, /Уточняем состояние/);
  await sandbox.screen(42, "paykeeper-issue");
  assert.equal(provider.count, 1);
  provider.operation("1", "501", "canceled");
  assert.match((await sandbox.screen(42, "paykeeper-refresh")).text, /Срок действия счёта истёк/);
  assert.ok(buttons(await sandbox.screen(42, "paykeeper-issue")).find(({ url }) => url?.endsWith("/bill/2")));
  provider.operation("2", "502", "stuck");
  assert.match((await sandbox.screen(42, "paykeeper-refresh")).text, /Оплата подтверждена/);
  assert.match((await sandbox.screen(42, "course")).text, /Пройдено уроков 0 из 6/);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM payments").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM viewers").get().n, 1);
  db.close();
});

test("видео чистовой главы использует сохранённый file_id после перезапуска", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "course-media-"));
  const path = join(directory, "navigation.sqlite");
  let navigation = openNavigation(path, 123);
  t.after(() => { navigation.close(); rmSync(directory, { recursive: true, force: true }); });
  let requests = [];
  let messageId = 0;
  const api = async (method, fields) => {
    if (method === "sendMessage") return { message_id: ++messageId };
    if (method === "editMessageMedia") {
      requests.push(fields);
      return { has_protected_content: true, video: { file_id: "persistent-file" } };
    }
    return true;
  };
  const options = { release: true, media, courseFlow: async (chat, action) => ({ text: "Тест", reply_markup: { inline_keyboard: [] },
    ...(action === "lesson:lesson-2" ? { clip: "lesson-2", restricted: true } : {}) }) };
  const chat = { id: 42, type: "private" };
  function press(id) {
    return { callback_query: { id: "1", from: { id: chat.id }, message: { chat, message_id: id, has_protected_content: true }, data: "lesson:lesson-2" } };
  }
  let handle = telegramDialog(api, username, new Blob(), navigation, options);
  await handle({ message: { chat, text: "/course" } });
  await handle(press(1));
  assert.ok(requests[0] instanceof FormData && requests[0].get("lesson-2") instanceof Blob);
  navigation.close();
  navigation = openNavigation(path, 123);
  requests = [];
  handle = telegramDialog(api, username, new Blob(), navigation, options);
  await handle(press(1));
  assert.equal(requests[0].media.media, "persistent-file");
});
