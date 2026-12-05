import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApp } from "../src/server.mjs";
import { openStore } from "../src/store.mjs";

async function start(options) {
  const app = createApp(options);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  return {
    base: "http://127.0.0.1:" + app.address().port,
    async stop() {
      if (!app.listening) return;
      const closed = once(app, "close");
      app.close();
      await closed;
    },
  };
}

function browser(base) {
  let cookie;
  return {
    async request(path, { fields, method, headers } = {}) {
      const response = await fetch(base + path, {
        method: method || (fields ? "POST" : "GET"),
        headers: { ...(cookie ? { cookie } : {}), ...headers },
        body: fields && new URLSearchParams(fields),
        redirect: "manual",
      });
      const set = response.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      const payload = (response.headers.get("content-type") || "").startsWith("video/")
        ? Buffer.from(await response.arrayBuffer())
        : await response.text();
      return { status: response.status, headers: response.headers, payload };
    },
  };
}

const signIn = (client, account) => client.request("/demo/sign-in", { fields: { account } });
const post = (client, path, fields = {}) => client.request(path, { fields });
const formProof = ({ payload }) => /name="proof" value="([^"]+)"/.exec(payload)?.[1];

test("демоформа PayKeeper открывает отдельный заказ и проводит только успешную имитацию", async (t) => {
  const app = await start({ dbPath: ":memory:" });
  t.after(() => app.stop());
  const customer = browser(app.base);
  const outsider = browser(app.base);
  const demo = await customer.request("/paykeeper-demo");
  assert.equal(demo.status, 200);
  assert.match(demo.payload, /action="https:\/\/demo\.paykeeper\.ru\/create\/"/);
  assert.match(demo.payload, /name="sum" value="100\.00"/);
  assert.doesNotMatch(demo.payload, /name="(?:client_email|client_phone|clientid)"/);
  assert.match(demo.headers.get("content-security-policy"), /form-action 'self' https:\/\/demo\.paykeeper\.ru/);
  const order = await post(customer, "/paykeeper-demo", { proof: formProof(demo) });
  const checkout = order.headers.get("location");
  assert.match(checkout, /^\/paykeeper-demo\/checkout\/[-\w]+$/);
  assert.match(order.headers.get("set-cookie"), /Path=\/paykeeper-demo; HttpOnly; SameSite=Strict/);
  const form = await customer.request(checkout);
  const payProof = formProof(form);
  assert.match(form.payload, /Тестовая карта/);
  assert.match(form.payload, /Имитация СБП/);
  assert.doesNotMatch(form.headers.get("content-security-policy"), /https:\/\/demo\.paykeeper\.ru/);
  assert.equal((await outsider.request(checkout)).status, 401);
  await post(outsider, "/paykeeper-demo", { proof: formProof(await outsider.request("/paykeeper-demo")) });
  assert.equal((await post(outsider, checkout + "/pay", { proof: payProof })).status, 403);

  for (const [channel, result, message] of [["card", "declined", /отклонён/], ["sbp", "canceled", /оплата отменена/]]) {
    const reply = await post(customer, checkout + "/pay", { channel, result, proof: payProof });
    assert.equal(reply.headers.get("location"), checkout + "?result=" + result);
    const pending = await customer.request(reply.headers.get("location"));
    assert.match(pending.payload, message);
    assert.match(pending.payload, /Имитировать оплату/);
  }
  assert.equal((await post(customer, checkout + "/refund", { proof: payProof })).status, 404);
  assert.equal((await post(customer, checkout + "/pay", { result: "bad", proof: payProof })).status, 400);
  assert.doesNotMatch((await customer.request(checkout + "?result=success")).payload, /Доступ к курсу открыт/);
  const results = await Promise.all([post(customer, checkout + "/pay", { channel: "sbp", result: "success", proof: payProof }),
    post(customer, checkout + "/pay", { channel: "sbp", result: "success", proof: payProof })]);
  for (const result of results) assert.equal(result.headers.get("location"), checkout);
  const paid = await customer.request(checkout);
  assert.match(paid.payload, /Доступ к курсу открыт/);
  assert.doesNotMatch(paid.payload, /Сымитировать.*возврат/);
  await post(customer, checkout + "/pay", { channel: "card", result: "success", proof: payProof });
  assert.match((await customer.request(checkout)).payload, /Доступ к курсу открыт/);
  assert.equal((await customer.request("/course")).status, 401);
  assert.notEqual((await post(customer, "/paykeeper-demo", { proof: formProof(await customer.request("/paykeeper-demo")) })).headers.get("location"), checkout);
  assert.equal((await customer.request(checkout)).status, 404);
});

test("демооплата проходит с Origin null без cookie, подпись остаётся обязательной", async (t) => {
  let now = 1_000;
  const app = await start({ dbPath: ":memory:", now: () => now });
  t.after(() => app.stop());
  const customer = browser(app.base);
  const demoPath = "/paykeeper-demo";
  const send = (path, fields) => customer.request(path, { fields, headers: { origin: "null", cookie: "" } });
  const demo = await customer.request(demoPath);
  assert.equal((await send(demoPath, {})).status, 403);
  assert.equal((await send("/demo/sign-in", { account: "parent" })).status, 403);

  const checkout = await send(demoPath, { proof: formProof(demo) });
  assert.equal(checkout.status, 200);
  const payPath = /action="([^\"]+\/pay)"/.exec(checkout.payload)[1];
  const declined = await send(payPath, { proof: formProof(checkout), result: "declined" });
  assert.equal(declined.status, 200);
  assert.match(declined.payload, /платёж отклонён/);

  const paid = await send(payPath, { proof: formProof(declined), channel: "sbp", result: "success" });
  assert.equal(paid.status, 200);
  assert.match(paid.payload, /Доступ к курсу открыт/);
  const refundPath = payPath.replace(/\/pay$/, "/refund");
  assert.equal((await send(refundPath, { proof: formProof(declined) })).status, 403);
  assert.doesNotMatch(paid.payload, /Сымитировать.*возврат/);
  now += 15 * 60_000;
  assert.equal((await send(demoPath, { proof: formProof(demo) })).status, 403);
});

test("миграция гасит старые ссылки замены и сохраняет действующие приглашения на свободные места", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "family-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "family.sqlite");
  const now = () => 10_000;
  const store = openStore(path, { now });
  for (const owner of ["parent", "another"]) {
    const order = store.checkout(owner);
    store.applyPayment({ paymentId: owner, attemptId: store.paymentAttempt(owner, order.id).id, amount: order.amount, currency: order.currency });
  }
  const first = store.createInvite("parent");
  store.confirmInviteByCode("parent", store.requestInvite("child", first));
  const valid = store.createInvite("another");
  const orderId = store.orderFor("parent").id;
  store.close();
  const legacy = new DatabaseSync(path);
  const old = "X".repeat(32);
  legacy.prepare("INSERT INTO invites (id, order_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
    .run("legacy-invite", orderId, createHash("sha256").update(old).digest("hex"), now() + 3600_000);
  legacy.exec("PRAGMA user_version=3");
  legacy.close();
  const newStore = openStore(path, { now });
  try {
    assert.equal(newStore.family("parent").hasInvite, false);
    assert.equal(newStore.family("parent").child.account_id, "child");
    assert.throws(() => newStore.requestInvite("stranger", old), { status: 410 });
    assert.throws(() => newStore.createInvite("parent"), { status: 409 });
    assert.match(newStore.requestInvite("second-child", valid), /^\d{6}$/);
  } finally {
    newStore.close();
  }
});

test("локальный маршрут семьи: оплата, постоянная привязка ребёнка, перезапуск и закрытие заказа в базе", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "course-test-"));
  const dbPath = join(directory, "course.sqlite");
  let app = await start({ dbPath });
  t.after(async () => {
    await app.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  const visitor = browser(app.base);
  assert.equal((await visitor.request("/demo")).status, 200);
  assert.equal((await visitor.request("/connect")).status, 404);
  assert.equal((await visitor.request("/connect/email")).status, 404);
  const freeVideo = await visitor.request("/media/demo.mp4");
  assert.equal(freeVideo.status, 200);
  assert.equal((await visitor.request("/lessons/lesson-1/video")).status, 401);
  assert.equal((await visitor.request("/demo/sign-in", {
    fields: { account: "parent" },
    headers: { origin: "https://example.invalid" },
  })).status, 403);

  const parent = browser(app.base);
  const child = browser(app.base);
  const other = browser(app.base);
  await signIn(parent, "parent");
  await signIn(child, "child");
  await signIn(other, "child-2");
  assert.equal((await child.request("/family")).status, 403);
  assert.equal((await parent.request("/lessons/lesson-1/video")).status, 403);
  const [first, second] = await Promise.all([post(parent, "/course/buy"), post(parent, "/course/buy")]);
  const checkout = first.headers.get("location");
  assert.match(checkout, /^\/checkout\//);
  assert.equal(checkout, second.headers.get("location"));
  assert.match((await parent.request(checkout)).payload, /Тестовая сумма/);
  await Promise.all([post(parent, checkout + "/pay"), post(parent, checkout + "/pay")]);
  assert.equal((await post(parent, "/course/buy")).headers.get("location"), "/course");
  const clip = await parent.request("/lessons/lesson-1/video", { headers: { range: "bytes=0-11" } });
  assert.equal(clip.status, 206);
  assert.equal(clip.payload.length, 12);
  assert.equal(clip.payload.subarray(4, 8).toString(), "ftyp");
  assert.notDeepEqual((await parent.request("/lessons/lesson-1/video")).payload, freeVideo.payload);

  const invitation = (await post(parent, "/family")).payload.match(/href="(\/invite\/[^"]+)"/)[1];
  const realCode = (await post(child, invitation)).payload.match(/<strong>(\d{6})<\/strong>/)[1];
  const otherCode = (await post(other, invitation)).payload.match(/<strong>(\d{6})<\/strong>/)[1];
  const activeInvites = (await parent.request("/family")).payload;
  const firstRequest = activeInvites.match(/Ребёнок ждёт подтверждения.*?name="request" value="([^"]+)"/)[1];
  assert.equal((await post(parent, "/family/confirm", { request: firstRequest, code: otherCode })).status, 409);
  assert.equal((await child.request("/course")).status, 403);
  const approval = await post(parent, "/family/confirm", { request: firstRequest, code: realCode });
  assert.equal(approval.status, 303);
  assert.equal((await post(parent, "/family/confirm", { request: firstRequest, code: realCode })).status, 303);
  assert.equal((await post(other, invitation)).status, 410);
  assert.equal((await other.request("/lessons/lesson-1/video")).status, 403);

  await post(child, "/lessons/lesson-3/complete");
  assert.doesNotMatch((await child.request("/course")).payload, /Курс завершён/);
  for (const lesson of ["lesson-1", "lesson-2"]) {
    assert.equal((await child.request("/lessons/" + lesson)).status, 200);
    await post(child, "/lessons/" + lesson + "/complete");
  }
  assert.match((await child.request("/course")).payload, /Курс завершён/);
  assert.doesNotMatch((await parent.request("/course")).payload, /Курс завершён/);

  const bound = await parent.request("/family");
  assert.match(bound.payload, /Аккаунт ребёнка закреплён/);
  assert.doesNotMatch(bound.payload, /Создать приглашение/);
  assert.equal((await post(parent, "/family")).status, 409);
  assert.equal((await post(parent, "/family/revoke")).status, 303);
  assert.equal((await other.request("/course")).status, 403);
  assert.match((await child.request("/course")).payload, /Курс завершён/);

  await app.stop();
  app = await start({ dbPath });
  const returning = browser(app.base);
  await signIn(returning, "child");
  assert.match((await returning.request("/course")).payload, /Курс завершён/);
  const restoredPath = join(directory, "restored.sqlite");
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    await backup(source, restoredPath);
  } finally {
    source.close();
  }
  const restored = openStore(restoredPath);
  try {
    assert.equal(restored.orderFor("parent").status, "paid");
    assert.equal(restored.courseFor("child").completed, true);
  } finally {
    restored.close();
  }
  const returningParent = browser(app.base);
  await signIn(returningParent, "parent");
  assert.equal((await post(returningParent, checkout + "/refund")).status, 404);
  const adminStore = openStore(dbPath);
  try {
    adminStore.refund("parent", adminStore.orderFor("parent").id);
  } finally {
    adminStore.close();
  }
  await post(returningParent, checkout + "/pay");
  assert.equal((await returning.request("/lessons/lesson-1/video")).status, 403);
  assert.match((await returningParent.request("/course")).payload, /проведён возврат/);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT COUNT(*) AS total FROM orders").get().total, 1);
    assert.equal(check.prepare("SELECT COUNT(*) AS total FROM payments").get().total, 1);
    assert.equal(check.prepare("SELECT COUNT(*) AS total FROM viewers").get().total, 2);
    assert.equal(check.prepare("SELECT access_expires_at FROM orders").get().access_expires_at, null);
  } finally {
    check.close();
  }
});

test("раздельные условия платежа, истечение приглашения и последовательный доступ к видео", async (t) => {
  let clock = 1000;
  const store = openStore(":memory:", { sequential: true, now: () => clock });
  try {
    const order = store.checkout("parent");
    const { id: attemptId } = store.paymentAttempt("parent", order.id);
    assert.throws(() => store.applyPayment({ paymentId: "manual", attemptId, amount: 1, currency: "RUB" }), /не совпадает/);
    assert.equal(store.orderFor("parent").status, "pending");
    assert.equal(store.applyPayment({ paymentId: "manual", attemptId, amount: order.amount, currency: "RUB" }), "paid");
    assert.throws(() => store.lessonFor("parent", "lesson-2"), /предыдущий урок/);
    const invite = store.createInvite("parent");
    clock += 3600000;
    assert.throws(() => store.requestInvite("child", invite), /истекло/);
    assert.doesNotThrow(() => store.lessonFor("parent", "lesson-1"));
  } finally {
    store.close();
  }
  const app = await start({ dbPath: ":memory:", sequential: true });
  t.after(() => app.stop());
  const parent = browser(app.base);
  await signIn(parent, "parent");
  const checkout = (await post(parent, "/course/buy")).headers.get("location");
  await post(parent, checkout + "/pay");
  assert.equal((await parent.request("/lessons/lesson-2/video")).status, 403);
  await post(parent, "/lessons/lesson-1/complete");
  assert.equal((await parent.request("/lessons/lesson-2/video")).status, 200);
});

test("переход из Telegram, подтверждение почты и восстановление одного заказа", async (t) => {
  const mailbox = [];
  const key = "d".repeat(64);
  let clock = 300000;
  const app = await start({
    dbPath: ":memory:",
    now: () => clock,
    identity: { file: ":memory:", key, deliver: async (mail) => mailbox.push(mail) },
  });
  t.after(() => app.stop());

  const guest = browser(app.base);
  const first = browser(app.base);
  const second = browser(app.base);
  const recovery = browser(app.base);

  async function handoff(id) {
    const response = await guest.request("/internal/telegram-handoff", {
      fields: { telegram_id: id },
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(response.status, 200);
    return JSON.parse(response.payload).code;
  }

  assert.equal((await post(guest, "/internal/telegram-handoff", { telegram_id: "821001" })).status, 403);
  assert.equal((await guest.request("/internal/telegram-handoff", {
    fields: { telegram_id: "821001" },
    headers: { authorization: "Bearer " + key, origin: "https://example.invalid" },
  })).status, 403);

  const expired = await handoff("821001");
  clock += 300000;
  assert.equal((await post(first, "/connect", { code: expired })).status, 400);
  const code = await handoff("821001");
  assert.equal((await post(first, "/connect", { code })).headers.get("location"), "/profile");
  assert.equal((await post(guest, "/connect", { code })).status, 400);
  assert.equal((await post(first, "/course/buy")).status, 403);
  assert.equal((await post(second, "/connect", { code: await handoff("821002") })).status, 303);

  assert.equal((await post(first, "/profile/email", { email: "first@example.test" })).status, 200);
  assert.equal(mailbox.at(-1).subject, "Подтверждение почты");
  const verify = mailbox.at(-1).code;
  assert.equal((await post(second, "/profile/email/confirm", { code: verify })).status, 400);
  assert.equal((await post(first, "/profile/email/confirm", { code: verify })).status, 303);
  assert.equal((await post(first, "/profile/email/confirm", { code: verify })).status, 400);
  assert.match((await first.request("/profile")).payload, /first@example\.test/);
  assert.doesNotMatch((await second.request("/profile")).payload, /first@example\.test/);
  assert.equal((await post(second, "/profile/email", { email: "first@example.test" })).status, 200);
  const duplicate = mailbox.at(-1).code;
  assert.equal((await post(second, "/profile/email/confirm", { code: duplicate })).status, 409);
  assert.equal((await second.request("/lessons/lesson-1/video")).status, 403);

  const checkout = (await post(first, "/course/buy")).headers.get("location");
  assert.match(checkout, /^\/checkout\//);
  await post(first, checkout + "/pay");
  assert.equal((await first.request("/lessons/lesson-1/video")).status, 200);
  assert.equal((await post(first, "/profile/sign-out")).status, 303);

  const previousCount = mailbox.length;
  assert.equal((await post(recovery, "/connect/email", { email: "unknown@example.test" })).status, 200);
  assert.equal(mailbox.length, previousCount);
  assert.equal((await post(recovery, "/connect/email", { email: "first@example.test" })).status, 200);
  assert.equal(mailbox.at(-1).subject, "Вход в веб-профиль");
  const login = mailbox.at(-1).code;
  assert.equal((await post(recovery, "/connect/email/confirm", { code: login })).status, 303);
  assert.equal((await recovery.request(checkout)).status, 200);
  assert.equal((await recovery.request("/lessons/lesson-1/video")).status, 200);
  assert.equal((await post(guest, "/connect/email/confirm", { code: login })).status, 400);

  const again = browser(app.base);
  assert.equal((await post(again, "/connect", { code: await handoff("821001") })).status, 303);
  assert.match((await again.request("/profile")).payload, /first@example\.test/);
  assert.equal((await again.request(checkout)).status, 200);
});
