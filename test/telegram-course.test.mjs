import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openStore } from "../src/store.mjs";
import { coursePrice, releaseLessons } from "../src/course-release.mjs";
import { releaseMedia } from "../src/release-media.mjs";
import { telegramCourse } from "../src/telegram-course.mjs";
import { openNavigation, telegramDialog } from "../src/telegram.mjs";

test("в Telegram родитель оплачивает заказ, привязывает ребёнка и открывает защищённые уроки", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "course-telegram-"));
  const path = join(directory, "course.sqlite");
  const navigationPath = join(directory, "navigation.sqlite");
  const demo = new Blob(["free"]);
  const paidDemo = new Blob(["paid"]);
  const chats = new Map();
  let answer;
  let store, navigation, handle;
  let now = 1_000_000;
  let next = 100;
  let failEdit = false;
  let dropProtection = false;

  function start() {
    store = openStore(path, { now: () => now, singleEnrollment: true });
    navigation = openNavigation(navigationPath, 60);
    handle = telegramDialog(telegram, "MyCourseRoomBot", demo, navigation, {
      paidDemo, courseFlow: telegramCourse(store, "MyCourseRoomBot", "TestAuthor"),
    });
  }

  async function telegram(method, body) {
    if (method === "answerCallbackQuery") {
      answer = body.text;
      return true;
    }
    if (method === "deleteMessage") {
      if (chats.get(body.chat_id)?.message_id === body.message_id) chats.delete(body.chat_id);
      return true;
    }
    const fields = body instanceof FormData ? Object.fromEntries(body) : body;
    const id = Number(fields.chat_id);
    const message = method === "sendMessage"
      ? { chat: { id, type: "private" }, message_id: ++next, has_protected_content: fields.protect_content }
      : { ...chats.get(id) };
    if (method !== "sendMessage") assert.equal(Number(fields.message_id), message.message_id);
    if (failEdit && method === "editMessageText") {
      failEdit = false;
      throw Object.assign(new Error("edit denied"), { status: 400 });
    }
    if (method === "editMessageMedia") {
      const media = typeof fields.media === "string" ? JSON.parse(fields.media) : fields.media;
      if (media.media.startsWith("attach://")) {
        const file = fields[media.media.slice("attach://".length)];
        message.video = { file_id: "fixture-" + await file.text() };
      } else {
        message.video = { file_id: media.media };
      }
      message.caption = media.caption;
      delete message.text;
      if (dropProtection) delete message.has_protected_content;
    } else {
      assert.ok(["sendMessage", "editMessageText", "editMessageCaption"].includes(method));
      if (fields.text) message.text = fields.text;
      if (fields.caption) message.caption = fields.caption;
    }
    message.reply_markup = typeof fields.reply_markup === "string" ? JSON.parse(fields.reply_markup) : fields.reply_markup;
    chats.set(id, message);
    return message;
  }

  function command(id, text) {
    return handle({ message: { chat: { id, type: "private" }, text } });
  }

  async function press(id, data, { stale = false } = {}) {
    const message = chats.get(id);
    if (!stale) assert.ok(buttons(id).some((button) => button.callback_data === data), "В экране есть кнопка " + data);
    await handle({ callback_query: { id: "test", from: { id }, message, data } });
    assert.equal(chats.get(id).message_id, message.message_id);
  }

  const text = (id) => chats.get(id).text ?? chats.get(id).caption;
  const buttons = (id) => chats.get(id).reply_markup.inline_keyboard.flat();
  const copy = (id) => buttons(id).find((button) => button.copy_text).copy_text.text;
  async function enterInvite(id, url) {
    await command(id, "/start " + new URL(url).searchParams.get("start"));
  }

  start();
  t.after(() => {
    navigation.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const parent = 60, child = 61, stranger = 62, otherBuyer = 63;

  await command(parent, "/start demo");
  await press(parent, "demo");
  assert.equal(chats.get(parent).video.file_id, "fixture-free");
  await press(parent, "demo_done");
  await press(parent, "feedback:demo");
  await press(parent, "feedback:demo:clear");
  assert.match(text(parent), /Спасибо/);
  await command(parent, "/course");
  await press(parent, "child-start", { stale: true });
  await press(parent, "confirm-child", { stale: true });
  await press(parent, "feedback:decline");
  await press(parent, "about");
  await press(parent, "feedback:decline");
  await press(parent, "feedback:decline:other");
  await command(parent, "/feedback Нужен другой формат");
  assert.match(text(parent), /Спасибо/);
  assert.equal(store.orderFor("tg:60"), undefined);
  await command(parent, "/help");
  assert.ok(buttons(parent).some((button) => button.url === "https://t.me/TestAuthor"));
  await command(parent, "/course");
  await press(parent, "lesson:lesson-1", { stale: true });
  assert.match(text(parent), /нет доступа/);
  assert.equal(chats.get(parent).video, undefined);
  await command(parent, "/course");
  await press(parent, "buy");
  assert.match(text(parent), /Деньги не списываются/);
  const orderId = store.orderFor("tg:60").id;
  assert.equal(store.orderFor("tg:60").status, "pending");

  failEdit = true;
  await press(parent, "test-pay");
  assert.equal(store.orderFor("tg:60").status, "paid");
  await press(parent, "test-pay");
  assert.equal(store.orderFor("tg:60").id, orderId);
  assert.equal(store.orderFor("tg:60").access_expires_at, null);
  await press(parent, "family");
  await press(parent, "invite");
  const revoked = copy(parent);
  await enterInvite(child, revoked);
  await press(child, "course");
  assert.match(text(child), /Код для родителя/);
  await press(parent, "family");
  await press(parent, "revoke");
  await press(child, "course");
  assert.match(text(child), /прислать новую ссылку/);
  assert.equal(buttons(child).some(({ callback_data }) => callback_data === "buy"), false);
  await enterInvite(child, revoked);
  assert.match(text(child), /Приглашение истекло/);

  await press(parent, "invite");
  const url = copy(parent);
  assert.match(url, /^https:\/\/t\.me\/MyCourseRoomBot\?start=child_[\w-]{32}$/);
  await enterInvite(parent, url);
  assert.match(text(parent), /с профиля ребёнка/);
  await enterInvite(stranger, url);
  const strangerCode = copy(stranger);
  await enterInvite(child, url);
  const code = copy(child);
  assert.notEqual(code, strangerCode);
  await enterInvite(child, url);
  assert.equal(copy(child), code);
  await press(child, "course");
  assert.equal(copy(child), code);
  await command(otherBuyer, "/course");
  await press(otherBuyer, "buy");
  await press(otherBuyer, "test-pay");
  await command(otherBuyer, code);
  assert.match(text(otherBuyer), /Код не найден/);
  await command(parent, "000000");
  assert.match(text(parent), /Код не найден/);
  await command(parent, "12345");
  assert.match(text(parent), /код из шести цифр/);
  assert.ok(buttons(parent).some((button) => button.callback_data === "invite"));
  await command(otherBuyer, "Отклонить " + strangerCode);
  assert.match(text(otherBuyer), /Код не найден/);
  await command(parent, "/course");
  await press(parent, "family");
  await press(parent, "reject-help");
  assert.match(text(parent), /Остальные заявки сохранятся/);
  await command(parent, "Отклонить " + strangerCode);
  assert.match(text(parent), /Заявка отклонена/);
  await command(parent, strangerCode);
  assert.match(text(parent), /заявка уже отклонена/);
  await press(stranger, "course");
  assert.match(text(stranger), /Родитель отклонил заявку/);
  await enterInvite(stranger, url);
  assert.match(text(stranger), /Родитель отклонил заявку/);
  await command(parent, code.slice(0, 3) + " " + code.slice(3));
  await command(parent, code);
  assert.match(text(parent), /Семейный доступ подтверждён/);
  await command(stranger, strangerCode);
  assert.match(text(stranger), /Нужен оплаченный заказ/);
  await press(child, "course");
  assert.match(text(child), /0 из 3/);
  assert.equal(buttons(child).some((button) => button.callback_data === "family"), false);
  assert.equal(chats.get(child).has_protected_content, true);
  delete chats.get(child).has_protected_content;
  await press(child, "lesson:lesson-3");
  assert.match(answer, /Откройте \/course/);
  assert.equal(chats.get(child).video, undefined);
  await command(child, "/course");
  dropProtection = true;
  const unprotected = chats.get(child);
  await handle({ callback_query: { id: "test", from: { id: child }, message: unprotected, data: "lesson:lesson-3" } });
  assert.match(answer, /Telegram не подтвердил защиту/);
  assert.equal(chats.has(child), false);
  dropProtection = false;
  await command(child, "/course");
  await press(child, "lesson:lesson-3");
  assert.equal(chats.get(child).video.file_id, "fixture-paid");
  assert.equal(chats.get(child).has_protected_content, true);
  await press(child, "done:lesson-3");
  await press(child, "course");
  assert.match(text(child), /1 из 3/);
  await press(child, "start");
  await press(child, "demo");
  assert.equal(chats.get(child).video.file_id, "fixture-free");
  await command(child, "/course");
  await press(child, "lesson:lesson-1");

  await command(parent, "/course");
  assert.match(text(parent), /0 из 3/);
  await press(parent, "lesson:lesson-1");
  await press(parent, "done:lesson-1");
  assert.match(text(parent), /отмечен пройденным/);
  store.close();
  navigation.close();
  now += 48 * 3_600_000;
  start();
  await press(parent, "lesson:lesson-2");
  await press(parent, "done:lesson-2");
  await press(parent, "lesson:lesson-3");
  await press(parent, "done:lesson-3");
  assert.match(text(parent), /Курс завершён/);
  await press(parent, "feedback:course");
  await press(parent, "feedback:course:more_practice");
  assert.match(text(parent), /Спасибо/);
  await command(parent, "/course");
  assert.match(text(parent), /вернуться в любое время/);
  assert.ok(buttons(parent).some((button) => button.callback_data === "lesson:lesson-3"));
  await press(parent, "family");
  assert.match(text(parent), /Аккаунт ребёнка закреплён/);
  assert.ok(!buttons(parent).some(({ callback_data }) => callback_data === "invite"));
  await press(parent, "invite", { stale: true });
  assert.match(text(parent), /уже привязан/);
  await command(parent, strangerCode);
  assert.match(text(parent), /уже привязан/);
  await enterInvite(stranger, url);
  assert.match(text(stranger), /Приглашение истекло/);
  assert.equal(store.activeViewer("tg:62"), undefined);
  assert.equal(store.activeViewer("tg:61").slot, "child");
  await press(parent, "course");
  await press(parent, "lesson:lesson-1");
  await press(parent, "course");
  await press(parent, "order");
  assert.ok(!buttons(parent).some(({ callback_data }) => callback_data.includes("refund")));
  await press(parent, "test-refund", { stale: true });
  assert.equal(store.orderFor("tg:60").status, "paid");
  store.refund("tg:60", orderId);
  await press(parent, "course");
  assert.match(text(parent), /проведён возврат/);
  assert.equal(chats.get(parent).video.file_id, "fixture-free");
  await press(child, "course");
  assert.match(text(child), /Семейный доступ сейчас закрыт/);
  assert.equal(chats.get(child).video.file_id, "fixture-free");
  await command(child, "/course");
  await press(child, "lesson:lesson-1", { stale: true });
  assert.equal(chats.get(child).video, undefined);
  assert.equal(store.checkout("tg:60").status, "refunded");

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM payments p JOIN attempts a ON a.id=p.attempt_id WHERE a.order_id=?").get(orderId).count, 1);
    assert.deepEqual(db.prepare("SELECT choice FROM feedback WHERE account_id=? ORDER BY stage").all("tg:60").map(({ choice }) => choice), ["more_practice", "other", "clear"]);
    assert.equal(db.prepare("SELECT comment FROM feedback WHERE account_id=? AND stage='decline'").get("tg:60").comment, "Нужен другой формат");
  } finally {
    db.close();
  }
});

test("в последовательном режиме Telegram закрывает следующий урок до отметки, а истёкший код не выдаёт доступ", () => {
  let now = 1000;
  const store = openStore(":memory:", { sequential: true, singleEnrollment: true, now: () => now });
  try {
    const flow = telegramCourse(store, "MyCourseRoomBot");
    flow(1, "buy");
    flow(1, "test-pay");
    assert.match(flow(1, "lesson:lesson-3").text, /предыдущий урок/);
    assert.equal(flow(1, "done:lesson-1").clip, "paid");
    assert.equal(flow(1, "lesson:lesson-2").clip, "paid");
    const invite = store.createInvite("tg:1");
    const code = store.requestInvite("tg:2", invite);
    now += 3_600_000;
    assert.match(flow(1, "confirm-child", code).text, /Код не найден/);
    assert.equal(store.activeViewer("tg:2"), undefined);
    assert.match(flow(2, "course").text, /прислать новую ссылку/);
    const currentInvite = store.createInvite("tg:1");
    flow(1, "confirm-child", store.requestInvite("tg:2", currentInvite));
    for (const id of ["lesson-1", "lesson-2", "lesson-3"]) flow(2, "done:" + id);
    assert.match(flow(1, "course").text, /1 из 3/);
    assert.match(flow(1, "feedback:course").text, /Что вы думаете о курсе/);
    assert.match(flow(2, "feedback:course").text, /Курс завершён/);
  } finally {
    store.close();
  }
});

test("предпросмотр ведёт от бесплатного урока к заглушке, шести видео и независимому прогрессу", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "course-preview-"));
  const store = openStore(":memory:", { catalog: releaseLessons, price: coursePrice, singleEnrollment: true });
  const navigation = openNavigation(":memory:", 1);
  t.after(() => {
    store.close();
    navigation.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const { id } of releaseLessons) {
    const path = join(directory, id + ".mp4");
    writeFileSync(path, "");
    truncateSync(path, 51_000_000);
  }
  assert.equal(releaseMedia(directory).size, 0);
  const media = releaseMedia(directory, false, true);
  assert.equal(media.size, 6);

  const parent = 30, child = 31;
  const messages = new Map();
  const sentFiles = [];
  let nextMessage = 0;
  let failUpload = false;
  const chat = (id) => ({ id, type: "private" });
  const active = (id) => messages.get(navigation.get(id));
  const controls = (id) => active(id).reply_markup.inline_keyboard.flat();
  const codes = (id) => controls(id).map(({ callback_data }) => callback_data);
  const handle = telegramDialog(async (method, args) => {
    if (method === "answerCallbackQuery") return true;
    if (method === "deleteMessage") return messages.delete(args.message_id);
    if (method === "sendMessage") {
      const message = { message_id: ++nextMessage, chat: chat(args.chat_id), text: args.text,
        reply_markup: args.reply_markup, has_protected_content: args.protect_content };
      messages.set(message.message_id, message);
      return message;
    }
    const message = messages.get(args.message_id);
    message.reply_markup = args.reply_markup;
    if (method === "editMessageText") {
      assert.equal(message.video, undefined);
      message.text = args.text;
    } else {
      assert.equal(method, "editMessageMedia");
      if (failUpload) throw Object.assign(new Error("test rejection"), { status: 413 });
      const value = args.media.media;
      sentFiles.push(value);
      message.video = { file_id: value.startsWith("file:") ? "cached-" + value.split("/").pop() : value };
      message.caption = args.media.caption;
      delete message.text;
    }
    return message;
  }, "MyCourseRoomBot", new Blob(), navigation, {
    release: true, localApi: true, media,
    courseFlow: telegramCourse(store, "MyCourseRoomBot", undefined, { release: true, media, price: coursePrice }),
  });
  const command = (id, text) => handle({ message: { chat: chat(id), text } });
  const press = (id, data, force = false) => {
    if (!force) assert.ok(codes(id).includes(data), "На экране есть " + data);
    return handle({ callback_query: { id: "callback", from: { id }, message: { ...active(id) }, data } });
  };

  await command(parent, "/start");
  assert.deepEqual(codes(parent), ["demo", "about", "help", "buy"]);
  await press(parent, "about");
  for (const { title, description } of releaseLessons) {
    assert.ok(active(parent).text.includes(title));
    assert.ok(active(parent).text.includes(description));
  }
  await press(parent, "help");
  assert.match(active(parent).text, /Помощь/);
  await press(parent, "demo");
  assert.match(sentFiles.at(-1), /^file:.*lesson-1\.mp4$/);
  const videoMessage = active(parent).message_id;
  assert.ok(codes(parent).includes("buy"));
  await press(parent, "demo_done");
  assert.equal(messages.has(videoMessage), false);
  assert.equal(active(parent).video, undefined);
  assert.match(active(parent).text, /волнение перед стартом/);
  await press(parent, "practice:lesson-1");
  await press(parent, "demo");
  assert.equal(sentFiles.at(-1), "cached-lesson-1.mp4");
  await press(parent, "buy");
  assert.match(active(parent).text, /2\s999 ₽.*\n\nСейчас это пример покупки/s);
  await press(parent, "lesson:lesson-6", true);
  assert.equal(active(parent).video, undefined);
  assert.match(active(parent).text, /нет доступа/);
  await press(parent, "buy");
  await press(parent, "test-pay");
  assert.match(active(parent).text, /Все шесть уроков открыты/);
  await press(parent, "invite");
  const invitation = controls(parent).find(({ copy_text }) => copy_text).copy_text.text;
  await command(child, "/start " + new URL(invitation).searchParams.get("start"));
  const code = controls(child).find(({ copy_text }) => copy_text).copy_text.text;
  await command(parent, code);
  await press(child, "course");
  assert.match(active(child).text, /Пройдено уроков 0 из 6/);
  assert.ok(!codes(child).includes("buy"));
  failUpload = true;
  await press(child, "lesson:lesson-6");
  assert.match(active(child).text, /Материал не открылся/);
  failUpload = false;
  await press(child, "lesson:lesson-6");
  assert.match(sentFiles.at(-1), /^file:.*lesson-6\.mp4$/);
  await press(child, "done:lesson-6");
  assert.match(active(child).text, /отмечен пройденным/);
  await press(child, "course");
  assert.match(active(child).text, /1 из 6/);
  await press(child, "lesson:lesson-1");
  for (const { id } of releaseLessons.slice(0, -1)) {
    await press(child, "done:" + id);
    if (id !== "lesson-5") await press(child, codes(child).find((value) => value.startsWith("lesson:")));
  }
  assert.match(active(child).text, /Все шесть уроков пройдены/);
  await command(parent, "/course");
  assert.match(active(parent).text, /0 из 6/);
  assert.ok(codes(parent).includes("feedback:course"));
});
