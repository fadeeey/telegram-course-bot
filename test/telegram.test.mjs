import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openNavigation, syncTelegramCommands, telegramClient, telegramDialog } from "../src/telegram.mjs";

const chat = { id: 42, type: "private" };

test("команды отправляют новый экран, кнопки обновляют его на месте", async () => {
  const calls = [];
  const navigation = new Map();
  let id = 100;
  const handle = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    if (method === "sendMessage") return { message_id: ++id };
    if (method === "editMessageMedia") return { message_id: id, video: { file_id: "cached-video" } };
  }, "MyCourseRoomBot", new Blob(["test"], { type: "video/mp4" }), navigation);

  await handle({ message: { chat, text: "/start demo" } });
  assert.equal(calls[0].method, "sendMessage");
  assert.equal(calls[0].body.chat_id, chat.id);
  assert.match(calls[0].body.text, /Смелее к старту/);
  const buttons = calls[0].body.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((button) => button.callback_data), ["demo", "course", "help"]);

  function click(data, message = {}) {
    return handle({ callback_query: { id: "callback-1", from: { id: chat.id }, message: {
      chat, message_id: navigation.get(chat.id), ...message,
    }, data } });
  }

  const firstMenu = navigation.get(chat.id);
  await handle({ message: { chat, text: "/start" } });
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["sendMessage", "deleteMessage"]);
  const secondMenu = navigation.get(chat.id);
  assert.notEqual(secondMenu, firstMenu);
  assert.equal(calls.at(-1).body.message_id, firstMenu);
  await click("course", { message_id: firstMenu });
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["deleteMessage", "answerCallbackQuery"]);
  assert.match(calls.at(-1).body.text, /актуальное меню/);
  await click("help");
  assert.equal(calls.at(-2).method, "editMessageText");
  assert.equal(calls.at(-2).body.message_id, secondMenu);
  await click("start");
  await click("demo");
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["editMessageMedia", "answerCallbackQuery"]);
  const upload = calls.at(-2).body;
  assert.equal(upload.get("demo").name, "demo.mp4");
  assert.equal(upload.get("chat_id"), String(chat.id));
  assert.equal(upload.get("message_id"), String(secondMenu));
  assert.equal(JSON.parse(upload.get("media")).media, "attach://demo");
  const video = { video: { file_id: "cached-video" } };
  await click("demo_done", video);
  assert.equal(calls.at(-2).method, "editMessageCaption");
  assert.match(calls.at(-2).body.caption, /Демоурок завершён/);
  await click("start", video);
  assert.match(calls.at(-2).body.caption, /Смелее к старту/);
  await click("demo", video);
  assert.equal(calls.at(-2).body.media.media, "cached-video");
  assert.equal(navigation.get(chat.id), secondMenu);

  await handle({ message: { chat, text: "/course@MyCourseRoomBot" } });
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["sendMessage", "deleteMessage"]);
  assert.match(calls.at(-2).body.text, /Покупка курса пока недоступна/);
  assert.deepEqual(calls.at(-2).body.reply_markup.inline_keyboard.flat().map(({ callback_data }) => callback_data), ["start"]);
  assert.doesNotMatch(calls.at(-2).body.text, /почт|https?:\/\/|код/);
  await handle({ message: { chat, text: "/help" } });
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["sendMessage", "deleteMessage"]);
  assert.match(calls.at(-2).body.text, /вернуться к бесплатному уроку/);

  const before = calls.length;
  await handle({ message: { chat: { id: 43, type: "group" }, text: "/start" } });
  await handle({ message: { chat, text: "/start@anotherbot" } });
  await handle({ callback_query: { id: "wrong-chat", from: { id: 999 }, message: { chat }, data: "demo" } });
  assert.equal(calls.length, before);
});

test("/richdemo отправляет видео и две кнопки внутри одного Rich Message", async () => {
  const calls = [];
  const handle = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    if (method === "sendRichMessage") return { message_id: 101 };
  }, "MyCourseRoomBot", new Blob(["test"], { type: "video/mp4" }));

  await handle({ message: { chat, text: "/richdemo" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "sendRichMessage");
  assert.equal(calls[0].body.get("chat_id"), String(chat.id));
  assert.equal(calls[0].body.get("demo").name, "demo.mp4");
  assert.equal(calls[0].body.has("reply_markup"), false);
  const { blocks } = JSON.parse(calls[0].body.get("rich_message"));
  assert.deepEqual(blocks.map(({ type }) => type), ["heading", "paragraph", "video", "buttons"]);
  assert.equal(blocks[2].video.media, "attach://demo");
  assert.deepEqual(blocks[3].buttons.map(({ callback_data }) => callback_data), ["demo_done", "start"]);

  const message = { chat, message_id: 101, rich_message: { blocks } };
  await handle({ callback_query: { id: "done", from: { id: chat.id }, message, data: "demo_done" } });
  assert.deepEqual(calls.slice(-2).map(({ method }) => method), ["editMessageText", "answerCallbackQuery"]);
  assert.equal(calls.at(-2).body.message_id, 101);
  assert.match(calls.at(-2).body.rich_message.blocks[0].text, /Демоурок завершён/);
  assert.deepEqual(calls.at(-2).body.reply_markup.inline_keyboard.flat().map(({ callback_data }) => callback_data), ["course", "start"]);
});

test("при отклонении Rich Message Telegram получает обычное видео", async (t) => {
  const methods = [];
  t.mock.method(console, "warn", () => {});
  const handle = telegramDialog(async (method) => {
    methods.push(method);
    if (method === "sendRichMessage") throw Object.assign(new Error(), { status: 400 });
  }, "MyCourseRoomBot", new Blob(["test"], { type: "video/mp4" }));
  await handle({ message: { chat, text: "/richdemo" } });
  assert.deepEqual(methods, ["sendRichMessage", "sendVideo"]);
});

test("навигация редактирует сохранённый экран после повторного открытия базы", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "course-navigation-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "navigation.sqlite");
  const calls = [];
  let repeated = false;
  const fake = async (method, body) => {
    calls.push({ method, body });
    if (method === "sendMessage") return { message_id: 110 };
    if (method === "editMessageText" && repeated) {
      throw Object.assign(new Error(), { status: 400, notModified: true });
    }
  };
  const blob = new Blob(["test"], { type: "video/mp4" });
  const first = openNavigation(path, 42);
  try {
    const handle = telegramDialog(fake, "MyCourseRoomBot", blob, first);
    await handle({ message: { chat, text: "/start" } });
  } finally {
    first.close();
  }

  const reopened = openNavigation(path, 42);
  try {
    const handle = telegramDialog(fake, "MyCourseRoomBot", blob, reopened);
    const course = { id: "course", from: { id: chat.id }, message: { chat, message_id: 110 }, data: "course" };
    await handle({ callback_query: course });
    assert.equal(calls.at(-2).method, "editMessageText");
    assert.equal(calls.at(-2).body.message_id, 110);
    assert.match(calls.at(-2).body.text, /Покупка курса/);
    repeated = true;
    await handle({ callback_query: course });
    assert.deepEqual(calls.map(({ method }) => method),
      ["sendMessage", "editMessageText", "answerCallbackQuery", "editMessageText", "answerCallbackQuery"]);
    assert.equal(calls.at(-1).body.text, undefined);
  } finally {
    reopened.close();
  }
});

test("замена меню сохраняет старую карточку при сбое отправки и отключает её кнопки, если удаление отклонено", async () => {
  const calls = [];
  const navigation = new Map([[chat.id, 110]]);
  let canSend = false;
  const handle = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    if (method === "deleteMessage") {
      throw Object.assign(new Error(), { status: 400 });
    }
    if (method === "sendMessage") {
      if (!canSend) throw Object.assign(new Error(), { status: 503 });
      return { message_id: 111 };
    }
  }, "MyCourseRoomBot", new Blob(["test"]), navigation);
  const start = { message: { chat, text: "/start" } };
  await assert.rejects(handle(start), { status: 503 });
  assert.equal(navigation.get(chat.id), 110);
  assert.deepEqual(calls.map(({ method }) => method), ["sendMessage"]);

  canSend = true;
  await handle(start);
  assert.equal(navigation.get(chat.id), 111);
  assert.deepEqual(calls.slice(-3).map(({ method }) => method),
    ["sendMessage", "deleteMessage", "editMessageReplyMarkup"]);
  assert.equal(calls.at(-2).body.message_id, 110);
  assert.deepEqual(calls.at(-1).body.reply_markup, { inline_keyboard: [] });
});

test("команда Rich Message заменяет предыдущий экран и становится актуальной", async () => {
  const calls = [];
  const navigation = new Map([[chat.id, 110]]);
  const handle = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    if (method === "sendRichMessage") return { message_id: 111 };
    if (method === "sendMessage") return { message_id: 112 };
  }, "MyCourseRoomBot", new Blob(["test"]), navigation);
  await handle({ message: { chat, text: "/richdemo" } });
  assert.equal(navigation.get(chat.id), 111);
  await handle({ message: { chat, text: "/start" } });
  assert.equal(navigation.get(chat.id), 112);
  assert.deepEqual(calls.filter(({ method }) => method === "deleteMessage").map(({ body }) => body.message_id), [110, 111]);
});

test("клиент Telegram сохраняет статус ошибки и исключает токен из сообщения", async () => {
  const token = "12345:test-secret";
  const down = telegramClient(token, undefined, async (url) => { throw new Error(url); });
  await assert.rejects(down("getMe"), (error) => error.status === 0 && !error.message.includes(token));
  const limited = telegramClient(token, undefined, async () => new Response(JSON.stringify({
    ok: false,
    error_code: 429,
    description: token,
    parameters: { retry_after: 2 },
  }), { status: 429 }));
  await assert.rejects(limited("getUpdates"), (error) =>
    error.status === 429 && error.retryAfter === 2 && !error.message.includes(token));
});

test("если Telegram отклоняет редактирование, кнопка подсказывает открыть новое меню", async () => {
  const calls = [];
  const handle = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    if (method === "editMessageText") throw Object.assign(new Error(), { status: 400 });
  }, "MyCourseRoomBot", new Blob(["test"]), new Map([[chat.id, 110]]));
  await handle({ callback_query: { id: "course", from: { id: chat.id }, message: { chat, message_id: 110 }, data: "course" } });
  assert.deepEqual(calls.map(({ method }) => method), ["editMessageText", "answerCallbackQuery"]);
  assert.match(calls.at(-1).body.text, /отправьте \/start/);
});


test("постоянное приветствие не становится активным экраном и не удаляется", async () => {
  const calls = [], navigation = new Map(); let id = 100;
  const flow = (_chat, action, input) => action === "start" ? { text: "Привет", persistent: true } : { text: `Меню ${input ?? ""}`, reply_markup: { inline_keyboard: [] } };
  const handle = telegramDialog(async (method, body) => { calls.push({ method, body }); if (method === "sendMessage") return { message_id: ++id }; }, "FixtureBot", new Blob(), navigation, { courseFlow: flow, learning: true });
  await handle({ update_id: 1, message: { chat, from: { id: 42 }, text: "/start" } });
  assert.equal(navigation.get(chat.id), undefined);
  await handle({ update_id: 2, message: { chat, from: { id: 42 }, text: "/skip" } });
  assert.equal(navigation.get(chat.id), 102);
  await handle({ update_id: 3, message: { chat, from: { id: 42 }, text: "/help" } });
  assert.ok(!calls.some(c => /^(?:deleteMessage|editMessage)/.test(c.method) && c.body.message_id === 101));
  assert.ok(calls.some(c => c.method === "deleteMessage" && c.body.message_id === 102));
});

test('fiscal profile requires the explicitly confirmed private sandbox', async () => {
  const runtime = await import('../src/telegram.mjs');
  assert.equal(typeof runtime.sandboxFiscalProfile, 'function');
  assert.equal(runtime.sandboxFiscalProfile(undefined, false), undefined);
  assert.equal(runtime.sandboxFiscalProfile('service_full_no_vat', true), 'service_full_no_vat');
  assert.throws(() => runtime.sandboxFiscalProfile('service_full_no_vat', false), /настройки/);
  assert.throws(() => runtime.sandboxFiscalProfile('unsupported', true), /настройки/);
});

test("learning notes come as a separate downloadable PDF after accepting rules", async (t) => {
  const { createLearningApplication } = await import("../src/learning/app.mjs");
  const calls = [];
  const navigation = new Map([[42, 11]]);
  const media = new Map([
    ["notes-lesson-1", { path: "/tmp/notes-lesson-1.pdf", type: "document", fixture: false }],
  ]);
  const app = createLearningApplication(":memory:", { secret: "notes-test", media });
  t.after(() => app.close());
  app.store.observe({ id: 42 });
  const order = app.store.checkout(42, { buyerRole: "athlete" });
  app.store.pay(42, order.id);
  const handle = telegramDialog(async (method, body) => {
    calls.push({ method, body });
    return { message_id: 12 };
  }, "FixtureBot", new Blob(), navigation, {
    learning: true, release: true, localApi: true, media, courseFlow: app.handle,
  });
  const click = (data, protectedContent = true) => handle({
    callback_query: {
      id: data, from: { id: 42 }, data,
      message: { message_id: 11, chat, has_protected_content: protectedContent },
    },
  });
  await click("notes:lesson-1", false);
  assert.equal(calls.some(x => x.method === "sendDocument"), false);
  await click("notes:lesson-1");
  const preview = calls.find(x => x.method === "editMessageText");
  assert.match(preview.body.text, /В каждом доступном блоке конспект можно открыть рядом с видео/);
  assert.equal(calls.some(x => x.method === "sendDocument"), false);

  calls.length = 0;
  await click("rules-accept");
  const card = calls.find(x => x.method === "editMessageText");
  assert.ok(card.body.reply_markup.inline_keyboard.flat().some(button => button.callback_data === "notes:lesson-1"));
  const documents = calls.filter(x => x.method === "sendDocument");
  assert.equal(documents.length, 1);
  assert.equal(documents[0].body.document, "file:///tmp/notes-lesson-1.pdf");
  assert.equal(documents[0].body.protect_content, undefined);
  assert.equal(navigation.get(42), 11);
});

test("documents are registered for production private chats and the staging owner", async () => {
  const run = async options => {
    const calls = [];
    await syncTelegramCommands(async (method, body) => calls.push({ method, ...body }), options);
    return calls;
  };
  const contract = { environment: "staging", courseMode: "learning", paymentMode: "paykeeper-live-test" };
  const staging = { release: true, contract, username: "MyCourseTestRoomBot", liveTest: { id: 42 }, ownerIds: new Set([42, 43]) };
  const [common, owner] = await run(staging);
  assert.deepEqual(common.scope, { type: "all_private_chats" });
  assert.ok(common.commands.every(entry => entry.command !== "documents"));
  assert.deepEqual(owner, {
    method: "setMyCommands",
    scope: { type: "chat", chat_id: 42 },
    commands: [...common.commands, { command: "documents", description: "Документы курса" }],
  });
  assert.deepEqual(await run({ ...staging, contract: { ...contract, environment: "production" } }), [common]);
  const [prod] = await run({ ...staging, username: "MyCourseRoomBot", contract: { environment: "production", courseMode: "learning" } });
  assert.deepEqual(prod.commands, owner.commands);
  assert.deepEqual(prod.scope, common.scope);
  assert.deepEqual(await run({ ...staging, ownerIds: new Set([43]) }), [common]);
  assert.deepEqual(await run({ ...staging, username: "AnotherTestBot" }), [common]);
});
