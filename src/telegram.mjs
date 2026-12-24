import { checkingText } from "./learning/notice-copy.mjs";
import { privateUpdateFor, guestFlow, guestOutbound } from "./runtime/guest.mjs";
import { mkdirSync, openAsBlob, readFileSync, renameSync, writeFileSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { openStore } from "./store.mjs";
import { telegramCourse } from "./telegram-course.mjs";
import { coursePrice, releaseLessons } from "./course-release.mjs";
import { releaseMedia } from "./release-media.mjs";
import { loadContract, verifyBot, callbackListenHost, bindVerifiedMedia, validateLiveTest, validateLive, learningOwnerIds, learningNotificationSettings } from "./runtime/contract.mjs";
import { startHealth } from "./runtime/health.mjs";
import { openUpdateQueue } from "./telegram-update-queue.mjs";
import { armShutdownDeadline, closeServerOnAbort, cleanupAll } from "./runtime/shutdown.mjs";

const menu = {
  inline_keyboard: [
    [{ text: "Смотреть бесплатный урок", callback_data: "demo" }],
    [{ text: "Мой курс", callback_data: "course" }, { text: "Помощь", callback_data: "help" }],
  ],
};
const goBack = { inline_keyboard: [[{ text: "К меню", callback_data: "start" }]] };
const demoButtons = { inline_keyboard: [[{ text: "Я посмотрел", callback_data: "demo_done" }, ...goBack.inline_keyboard[0]]] };
const afterDemo = { inline_keyboard: [[{ text: "Мой курс", callback_data: "course" }, { text: "К меню", callback_data: "start" }]] };
const commands = [
  { command: "start", description: "Открыть меню" },
  { command: "course", description: "Мой курс" },
  { command: "help", description: "Помощь" },
  { command: "richdemo", description: "Проверить карточку урока" },
];
export async function syncTelegramCommands(call, { release, contract, username, liveTest, ownerIds }) {
  const available = release ? commands.filter(({ command }) => command !== "richdemo")
    .map(command => command.command === "course" ? { ...command, description: "Программа и мои уроки" } : command) : commands;
  if (release && contract?.environment === "production" && contract.courseMode === "learning" &&
      username?.toLowerCase() === "mycourseroombot") {
    available.push({ command: "documents", description: "Документы курса" });
  }
  await call("setMyCommands", { commands: available, scope: { type: "all_private_chats" } });
  if (contract?.environment === "staging" && contract.courseMode === "learning" &&
      contract.paymentMode === "paykeeper-live-test" && username?.toLowerCase() === "mycoursetestroombot" &&
      Number.isSafeInteger(liveTest?.id) && ownerIds.has(liveTest.id)) {
    await call("setMyCommands", {
      commands: [...available, { command: "documents", description: "Документы курса" }],
      scope: { type: "chat", chat_id: liveTest.id },
    });
  }
}

const textActions = new Set(["child-start", "confirm-child", "reject-child", "decline-message"]);
const screens = {
  start: { text: "Здравствуйте! «Смелее к старту» — курс спортивной психологии для юных горнолыжников и их родителей. Начните с бесплатного деморолика.", reply_markup: menu },
  course: { text: "Покупка курса пока недоступна. Бесплатный урок можно посмотреть из меню.", reply_markup: goBack },
  help: { text: "Нажмите «К меню», чтобы вернуться к бесплатному уроку.", reply_markup: goBack },
  demo_done: { text: "Демоурок завершён. Можно открыть «Мой курс» или вернуться к меню.", reply_markup: afterDemo },
};

// Use the existing protected runtime log, and never write message contents or identities.
export function ownerScreenDiagnostics(call, ownerIds, log = console.log, now = () => new Date()) {
  const write = data => { try { log(JSON.stringify({ ...data, time: now().toISOString() })); } catch { /* Diagnostics cannot affect delivery. */ } };
  const owner = id => Number.isSafeInteger(id) && ownerIds.has(id);
  const trace = (id, event, messageId) => {
    if (owner(id) && ['stale_free', 'open_free'].includes(event) && Number.isSafeInteger(messageId) && messageId > 0)
      write({ event, message_id: messageId });
  };
  const wrapped = async (method, params, timeout) => {
    const field = key => params instanceof FormData ? params.get(key) : params?.[key];
    const chat = Number(field('chat_id'));
    let media = field('media');
    if (typeof media === 'string') { try { media = JSON.parse(media); } catch { media = undefined; } }
    const isVideo = method === 'sendVideo' || (method === 'editMessageMedia' && media?.type === 'video');
    let result;
    try { result = await call(method, params, timeout); }
    catch (error) {
      if (isVideo && owner(chat)) {
        const id = Number(field('message_id'));
        write({event:'owner_video',source:method === 'sendVideo' ? 'send' : 'edit',outcome:'failure', ...(Number.isSafeInteger(id) && id > 0 ? {message_id:id} : {})});
      }
      throw error;
    }
    if (!owner(chat) || result?.chat?.type !== 'private' || result.chat.id !== chat || !Number.isSafeInteger(result.message_id) || result.message_id <= 0) return result;
    if (isVideo) write({event:'owner_video',source:method === 'sendVideo' ? 'send' : 'edit',outcome:'success',message_id:result.message_id});
    if (!['sendMessage', 'editMessageText'].includes(method) || params instanceof FormData) return result;
    const body = typeof params.text === 'string' ? params.text :
      Array.isArray(params.rich_message?.blocks) ? params.rich_message.blocks.map(block => typeof block?.text === 'string' ? block.text : '').join('') : '';
    write({ event: 'owner_text_screen', message_id: result.message_id,
      source: method === 'sendMessage' ? 'send' : 'edit', generic_menu: body.includes('Выберите действие в меню.') });
    return result;
  };
  wrapped.trace = trace;
  return wrapped;
}

class TelegramError extends Error {
  constructor(status, retryAfter, description) {
    super(status ? "Telegram API: HTTP " + status : "Запрос к Telegram не завершился.");
    this.status = status;
    this.retryAfter = retryAfter;
    this.notModified = status === 400 && /\bmessage is not modified\b/i.test(description ?? "");
  }
}

export function telegramClient(token, signal, request = fetch, localApi = false) {
  const base = localApi ? "http://telegram-bot-api:8081" : "https://api.telegram.org";
  return async (method, fields = {}, timeout = 20000) => {
    const multipart = fields instanceof FormData;
    const requestSignal = AbortSignal.timeout(timeout);
    let response;
    try {
      response = await request(base + "/bot" + token + "/" + method, {
        method: "POST",
        headers: multipart ? undefined : { "Content-Type": "application/json" },
        body: multipart ? fields : JSON.stringify(fields),
        signal: signal ? AbortSignal.any([signal, requestSignal]) : requestSignal,
        redirect: "error",
      });
    } catch {
      throw new TelegramError(0);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new TelegramError(response.ok ? 0 : response.status);
    }
    if (!response.ok || !payload?.ok) {
      throw new TelegramError(payload?.error_code || response.status, payload?.parameters?.retry_after, payload?.description);
    }
    return payload.result;
  };
}

export function openNavigation(file, botId) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS navigation (bot_id INTEGER, chat_id INTEGER, message_id INTEGER NOT NULL, clip TEXT, PRIMARY KEY (bot_id, chat_id)) STRICT");
  if (!db.prepare("PRAGMA table_info(navigation)").all().some(({ name }) => name === "clip")) {
    db.exec("ALTER TABLE navigation ADD COLUMN clip TEXT");
  }
  const read = db.prepare("SELECT message_id, clip FROM navigation WHERE bot_id=? AND chat_id=?");
  const write = db.prepare(`INSERT INTO navigation (bot_id, chat_id, message_id) VALUES (?, ?, ?)
    ON CONFLICT (bot_id, chat_id) DO UPDATE SET message_id=excluded.message_id, clip=NULL`);
  const mark = db.prepare("UPDATE navigation SET clip=? WHERE bot_id=? AND chat_id=? AND message_id=?");
  const remove = db.prepare("DELETE FROM navigation WHERE bot_id=? AND chat_id=?");
  db.exec(`CREATE TABLE IF NOT EXISTS telegram_files (
    bot_id INTEGER NOT NULL, asset TEXT NOT NULL, fingerprint TEXT NOT NULL, file_id TEXT NOT NULL,
    PRIMARY KEY (bot_id, asset)
  ) STRICT`);
  const findFile = db.prepare("SELECT file_id FROM telegram_files WHERE bot_id=? AND asset=? AND fingerprint=?");
  const saveFile = db.prepare(`INSERT INTO telegram_files VALUES (?, ?, ?, ?)
    ON CONFLICT (bot_id, asset) DO UPDATE SET fingerprint=excluded.fingerprint, file_id=excluded.file_id`);
  const forgetFile = db.prepare("DELETE FROM telegram_files WHERE bot_id=? AND asset=?");
  return {
    get: (chat) => read.get(botId, chat)?.message_id,
    set: (chat, message) => write.run(botId, chat, message),
    clip: (chat) => read.get(botId, chat)?.clip,
    markClip: (chat, message, clip) => mark.run(clip, botId, chat, message),
    delete: (chat) => remove.run(botId, chat),
    file: (asset, fingerprint) => findFile.get(botId, asset, fingerprint)?.file_id,
    saveFile: (asset, fingerprint, id) => saveFile.run(botId, asset, fingerprint, id),
    forgetFile: (asset) => forgetFile.run(botId, asset),
    close: () => db.close(),
  };
}

export function telegramDialog(call, username, demo, navigation = new Map(), { courseFlow, paidDemo, media = new Map(), release = false, localApi = false, learning = false, retireTemporary, isFamilyNotice, isInvoiceNotice, isPaymentCheck, checkPayment, traceOwnerEvent } = {}) {
  const cachedVideos = new Map();
  const checking = new Set();

  async function retire(chat, messageId, wasPaid = false) {
    if (!messageId) return;
    const target = { chat_id: chat, message_id: messageId };
    try {
      await call("deleteMessage", target);
    } catch {
      if (wasPaid) {
        try {
          await showMedia(chat, { message_id: messageId }, {
            clip: "demo", text: "Этот экран закрыт. Откройте «Мой курс» командой /course.", reply_markup: goBack,
          });
          return;
        } catch {
          console.warn("Не удалось убрать видео с предыдущего экрана.");
        }
      }
      try {
        await call("editMessageReplyMarkup", { ...target, reply_markup: { inline_keyboard: [] } });
      } catch {
        console.warn("Предыдущий экран навигации остался в истории.");
      }
    }
  }

  async function activate(chat, sent) {
    const previous = navigation.get(chat);
    if (sent?.message_id > 0) {
      const wasPaid = navigation.clip?.(chat) === "paid";
      navigation.set(chat, sent.message_id);
      if (previous !== sent.message_id) await retire(chat, previous, wasPaid);
    }
  }

  async function sendText(chat, { text, reply_markup, persistent, entities, link_preview_options }) {
    const sent = await call("sendMessage", { chat_id: chat, text, reply_markup, ...(entities ? { entities } : {}), ...(link_preview_options ? { link_preview_options } : {}),
      ...(courseFlow ? { protect_content: true } : {}) });
    if (!persistent) await activate(chat, sent);
  }

  function sendLegalFiles(chat, files) {
    const upload = new FormData();
    upload.set("chat_id", String(chat));
    upload.set("protect_content", "true");
    const docs = files.map(({ title, text }, index) => {
      const field = "legal_" + index;
      upload.set(field, new Blob([text], { type: "text/plain;charset=utf-8" }), title + ".txt");
      return { type: "document", media: "attach://" + field, caption: title };
    });
    if (docs.length === 1) {
      upload.set("document", docs[0].media);
      upload.set("caption", docs[0].caption);
      return call("sendDocument", upload);
    }
    upload.set("media", JSON.stringify(docs));
    return call("sendMediaGroup", upload);
  }

  function editScreen(chat, message, { text, reply_markup, entities, link_preview_options }) {
    const target = { chat_id: chat, message_id: message.message_id, reply_markup };
    if (message.video || message.document) return call("editMessageCaption", { ...target, caption: text });
    if (message.rich_message) {
      return call("editMessageText", { ...target, rich_message: { blocks: [{ type: "paragraph", text }] } });
    }
    return call("editMessageText", { ...target, text, ...(entities ? { entities } : {}), ...(link_preview_options ? { link_preview_options } : {}) });
  }

  async function showMedia(chat, message, { clip, text: caption, reply_markup, restricted, downloadable }) {
    const asset = media.get(clip);
    const type = asset?.type ?? "video";
    const paid = restricted || clip === "paid";
    const target = { chat_id: chat, reply_markup };
    const method = message ? "editMessageMedia" : type === "video" ? "sendVideo" : "sendDocument";
    if (message) target.message_id = message.message_id;
    else if (courseFlow && !downloadable) target.protect_content = true;
    if (message && paid) navigation.markClip?.(chat, message.message_id, "paid");
    async function deliver(fields, timeout) {
      const sent = await call(method, fields, timeout);
      if (message) navigation.markClip?.(chat, message.message_id, paid ? "paid" : "demo");
      if (sent?.[type]?.file_id) {
        if (asset) navigation.saveFile?.(clip, asset.fingerprint, sent[type].file_id);
        else cachedVideos.set(clip, sent[type].file_id);
      }
      return sent;
    }
    const cover = type === "video" ? asset?.cover : undefined;
    const options = { caption, ...(type === "video" ? { supports_streaming: true, ...asset?.video, ...(cover ? { cover: "attach://course_cover" } : {}) } : {}) };
    const content = (file) => message
      ? { media: { type, media: file, ...options } }
      : { [type]: file, ...options };
    async function prepare(file, uploadVideo = false) {
      const fields = { ...target, ...content(file) };
      if (!cover && !uploadVideo) return fields;
      const upload = new FormData();
      for (const [key, value] of Object.entries(fields)) {
        upload.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
      }
      if (cover) upload.set("course_cover", await openAsBlob(cover.path, { type: "image/jpeg" }), "cover.jpg");
      if (uploadVideo) {
        const blob = asset ? await openAsBlob(asset.path, { type: type === "video" ? "video/mp4" : "application/pdf" }) : clip === "paid" ? paidDemo : demo;
        upload.set(clip, blob, asset?.filename ?? clip + ".mp4");
      }
      return upload;
    }
    const fileId = asset ? navigation.file?.(clip, asset.fingerprint) : cachedVideos.get(clip);
    if (fileId) {
      try {
        return await deliver(await prepare(fileId));
      } catch (error) {
        if (error.status !== 400 || error.notModified) throw error;
        if (asset) navigation.forgetFile?.(clip);
        else cachedVideos.delete(clip);
      }
    }
    if (localApi && asset && !asset.fixture) {
      return deliver(await prepare(pathToFileURL(asset.path).href), 180_000);
    }
    return deliver(await prepare("attach://" + clip, true), release ? 180_000 : undefined);
  }

  const demoScreen = { clip: "demo", text: "Деморолик для проверки воспроизведения.", reply_markup: demoButtons };
  async function getScreen(chat, action, input, context) {
    return await courseFlow?.(chat, action, input, context) ?? (!learning && Object.hasOwn(screens, action) ? screens[action] : undefined);
  }

  async function sendCommand(chat, action, input, context) {
    if (action !== "richdemo") {
      const content = await getScreen(chat, action === "start" && input === "payment" ? "course" : action, input, context);
      if (content?.legalFiles) return sendLegalFiles(chat, content.legalFiles);
      if (content) {
        await sendText(chat, content);
        await retireTemporary?.(call, chat, navigation.get(chat)).catch(() => {});
      }
    } else {
      const upload = new FormData();
      upload.set("chat_id", String(chat));
      if (courseFlow) upload.set("protect_content", "true");
      upload.set("demo", demo, "demo.mp4");
      upload.set("rich_message", JSON.stringify({
        blocks: [
          { type: "heading", size: 3, text: "Бесплатный урок" },
          { type: "paragraph", text: "Смелее к старту. Короткое видео для проверки карточки урока." },
          { type: "video", video: { type: "video", media: "attach://demo", supports_streaming: true } },
          {
            type: "buttons",
            buttons: [
              { text: "Я посмотрел", callback_data: "demo_done", style: "primary" },
              { text: "К меню", callback_data: "start" },
            ],
          },
        ],
      }));
      try {
        await activate(chat, await call("sendRichMessage", upload));
      } catch (error) {
        if (![400, 404, 413].includes(error.status)) throw error;
        console.warn("Telegram отклонил карточку Rich Message: HTTP " + error.status + ".");
        await activate(chat, await showMedia(chat, null, demoScreen));
      }
    }
  }

  return async (update) => {
    const message = update.message;
    const query = update.callback_query;
    if (learning && update.my_chat_member?.chat?.type === "private" &&
      ["kicked", "member"].includes(update.my_chat_member.new_chat_member?.status)) {
      const action = update.my_chat_member.new_chat_member.status === "kicked" ? "telegram:block" : "telegram:unblock";
      await courseFlow(update.my_chat_member.chat.id, action, undefined, { updateId: update.update_id });
      return;
    }
    if (query?.message?.chat?.type === "private" && query.message.chat.id === query.from?.id) {
      const chat = query.from.id;
      const answer = { callback_query_id: query.id };
      let acknowledged = false;
      const familyNotice = learning && isFamilyNotice?.(chat, query.message.message_id, query.data) === true;
      const notice = learning && isInvoiceNotice?.(chat, query.message.message_id, query.data) === true;
      if (learning && query.data === "owner:noop") {
        // Preview buttons only acknowledge the tap. The owner's menu stays active.
      } else if ((navigation.get(chat) !== query.message.message_id || !query.message.message_id) && !notice && !familyNotice) {
        if (learning && ['demo','demo:about'].includes(query.data)) {
          traceOwnerEvent?.(chat, 'stale_free', query.message.message_id);
          answer.text = "Это старое меню. Отправьте /start и откройте урок из актуального меню.";
        } else answer.text = "Откройте актуальное меню командой /start.";
      } else if (typeof query.data !== "string" || textActions.has(query.data) ||
        (learning && (query.data === "input" || query.data.startsWith("telegram:")))) {
        answer.text = "Эта кнопка недоступна. Откройте меню командой /start.";
      } else if (courseFlow && /^(?:lesson|done|notes|material):/.test(query.data) && query.message.has_protected_content !== true) {
        answer.text = "Откройте /course, чтобы получить новую карточку с защитой видео.";
      } else {
        try {
          if (learning && isPaymentCheck?.(chat, query.data)) {
            await call("answerCallbackQuery", { ...answer, text: "Проверяем оплату…" }).catch(error => { if (error.status !== 400) throw error; });
            acknowledged = true;
            const key = chat + ":" + query.message.message_id;
            if (checking.has(key)) return;
            checking.add(key);
            try {
              const edit = async body => {
                try { await editScreen(chat, query.message, body); }
                catch (error) { if (!error.notModified) throw error; }
                return { message_id: query.message.message_id };
              };
              await edit({ text: checkingText, reply_markup: { inline_keyboard: [] } });
              const result = await checkPayment(chat, query.data, edit, call);
              if (result) await edit(result);
            } finally { checking.delete(key); }
            return;
          }
          const content = !release && query.data === "demo" ? demoScreen : await getScreen(chat, query.data, undefined,
            { user: query.from, ...(familyNotice ? { messageId: query.message.message_id } : {}), updateId: update.update_id, chatType: "private", chat: { id: chat, type: "private" } });
          if (learning && ['demo','demo:about'].includes(query.data) && content) traceOwnerEvent?.(chat, 'open_free', query.message.message_id);
          const hasMedia = query.message.video || query.message.document || navigation.clip?.(chat);
          const asset = content?.clip && media.get(content.clip);
          if (familyNotice && content) {
            await editScreen(chat, query.message, { text: content.text, reply_markup: { inline_keyboard: [] } });
          } else if (learning && content?.notificationPreview) {
            await sendText(chat, content);
          } else if (learning && content?.legalFiles) {
            await sendLegalFiles(chat, content.legalFiles);
          } else if (learning && content?.documentClip) {
            const clip = content.documentClip;
            if (media.get(clip)?.type !== "document") throw Object.assign(new Error("Конспект недоступен."), { status: 400 });
            if (query.data === "rules-accept") {
              const card = await getScreen(chat, "block:" + clip.slice("notes-".length));
              if (card) await editScreen(chat, query.message, card);
            }
            await showMedia(chat, null, { clip, text: content.text, downloadable: true });
          } else if (learning && content?.restricted && query.message.has_protected_content !== true) {
            await sendText(chat, { text: "Откройте материалы с новой защищённой карточки.", reply_markup: goBack });
          } else if (release && content?.clip && !asset) {
            const unavailable = { text: "Материал пока не опубликован.", reply_markup: goBack };
            if (hasMedia) await sendText(chat, unavailable);
            else await editScreen(chat, query.message, unavailable);
          } else if (content?.clip) {
            if (release && !navigation.file?.(content.clip, asset.fingerprint)) {
              await call("answerCallbackQuery", { ...answer, text: asset.type === "video" ? "Загружаем видео…" : "Загружаем файл…" })
                .catch((error) => { if (error.status !== 400) throw error; });
              acknowledged = true;
            }
            let visible;
            let delivered = true;
            try {
              visible = await showMedia(chat, query.message, content);
            } catch (error) {
              if (!release || ![0, 400, 413].includes(error.status) || error.notModified) throw error;
              delivered = false;
              await sendText(chat, { text: "Материал не открылся. Попробуйте ещё раз или вернитесь в меню.",
                reply_markup: { inline_keyboard: [[{ text: "Попробовать снова", callback_data: query.data }], ...goBack.inline_keyboard] } });
            }
            if (delivered && (content.restricted || content.clip === "paid") && visible?.has_protected_content !== true) {
              await retire(chat, query.message.message_id, true);
              navigation.delete(chat);
              const text = "Telegram не подтвердил защиту материала. Откройте курс, чтобы повторить.";
              if (acknowledged) await sendText(chat, { text, reply_markup: goBack });
              else answer.text = release ? text : "Telegram не подтвердил защиту видео. Откройте /course, чтобы повторить.";
            }
          } else if (content?.entities && (query.message.rich_message || query.message.video || query.message.document)) {
            await sendText(chat, content);
          } else if (release && content && hasMedia) {
            await sendText(chat, content);
          } else if (content?.hidePaid && (query.message.video || query.message.document || navigation.clip?.(chat) === "paid")) {
            await showMedia(chat, query.message, { ...content, clip: "demo" });
          } else if (content && notice) await sendText(chat, content);
          else if (content) await editScreen(chat, query.message, content);
          else answer.text = "Эта кнопка устарела. Откройте меню командой /start.";
          if (content && !content.legalFiles && !content.notificationPreview) await retireTemporary?.(call, chat, navigation.get(chat)).catch(() => {});
        } catch (error) {
          if (error.status !== 400) throw error;
          if (!error.notModified) answer.text = "Не удалось обновить сообщение. Попробуйте ещё раз или отправьте /start.";
        }
      }
      if (acknowledged) return;
      try {
        await call("answerCallbackQuery", answer);
      } catch (error) {
        if (error.status !== 400) throw error;
      }
      return;
    }
    if (message?.chat?.type !== "private" || typeof message.text !== "string") return;
    const text = message.text.trim();
    if (learning) {
      if (message.from?.id !== message.chat.id || message.from?.is_bot) return;
      const context = { user: message.from, updateId: update.update_id, chatType: message.from?.id === message.chat.id ? "private" : undefined, chat: { id: message.chat.id, type: "private" } };
      const match = /^\/(start|course|help|settings|admin|staff|id|documents)(?:@([A-Za-z0-9_]+))?(?:\s+(\S+))?$/i.exec(text);
      if (match && (!match[2] || match[2].toLowerCase() === username.toLowerCase())) {
        const action = match[1].toLowerCase();
        const input = match[3];
        if (action === "staff") return sendCommand(message.chat.id, "support-admin-list:0", undefined, context);
        const document = action === "start" && /^legal_beta_([a-f0-9]{20})_(privacy|consent|offer)$/.exec(input);
        if (document) return sendCommand(message.chat.id, `legal-beta:${document[1]}:document:${document[2]}`, undefined, context);
        const invitation = action === "start" && /^child_([A-Za-z0-9_-]{32})$/.exec(input);
        if (invitation) return sendCommand(message.chat.id, "child-start", invitation[1], context);
        const link = action === "start" && /^go_(course|course-tips|help|habits|settings|tickets|training)$/.exec(input);
        if (link) return sendCommand(message.chat.id, link[1], undefined, context);
        const block = action === "start" && /^go_block_([A-Za-z0-9_-]{1,55})$/.exec(input);
        if (block) return sendCommand(message.chat.id, "deep-block:" + block[1], undefined, context);
        const ticket = action === "start" && /^go_ticket_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(input);
        if (ticket) return sendCommand(message.chat.id, "support-ticket:" + ticket[1], undefined, context);
        return sendCommand(message.chat.id, action, input, context);
      }
      if (!text.startsWith("/") || /^\/skip(?:@[A-Za-z0-9_]+)?$/i.test(text)) await sendCommand(message.chat.id, "input", text.replace(/^\/skip@[^ ]+$/i, "/skip"), context);
      return;
    }
    const code = courseFlow && text.length <= 32 && /^(?:код[ \t]+)?(\d[\d \t-]*)$/iu.exec(text);
    if (code) {
      await sendCommand(message.chat.id, "confirm-child", code[1].replace(/[ \t-]/g, ""));
      return;
    }
    const rejection = courseFlow && text.length <= 48 && /^отклонить(?:[ \t]+(\d[\d \t-]*))?$/iu.exec(text);
    if (rejection) {
      await sendCommand(message.chat.id, "reject-child", (rejection[1] ?? "").replace(/[ \t-]/g, ""));
      return;
    }
    const feedback = courseFlow && /^\/feedback(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text);
    if (feedback && (!feedback[1] || feedback[1].toLowerCase() === username.toLowerCase())) {
      await sendCommand(message.chat.id, "decline-message", feedback[2]);
      return;
    }
    const match = /^\/(start|course|help|richdemo)(?:@([A-Za-z0-9_]+))?(?:\s+(\S+))?(?=\s|$)/.exec(text);
    if (match && (!match[2] || match[2].toLowerCase() === username.toLowerCase())) {
      const invitation = courseFlow && match[1] === "start" && /^child_([A-Za-z0-9_-]{32})$/.exec(match[3]);
      if (invitation) {
        await sendCommand(message.chat.id, "child-start", invitation[1]);
        return;
      }
      if (release && match[1] === "richdemo") return;
      await sendCommand(message.chat.id, match[1], match[3] === "payment" ? "payment" : undefined);
    }
  };
}

function readOffset(file, botId) {
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (state.botId === botId && Number.isSafeInteger(state.offset) && state.offset > 0
        && Number.isFinite(state.savedAt) && state.savedAt >= Date.now() - 86400000) return state.offset;
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  return 0;
}

function writeOffset(file, botId, offset) {
  const pending = file + ".tmp";
  writeFileSync(pending, JSON.stringify({ botId, offset, savedAt: Date.now() }), { mode: 0o600 });
  renameSync(pending, file);
}

export function sandboxRequest(base, key, signal, request = fetch) {
  if (!base || !/^[a-f0-9]{64}$/.test(key ?? "")) throw new Error("Проверьте настройки внутреннего сервиса PayKeeper.");
  const origin = new URL(base);
  return async (path, data = {}) => {
    const timeout = AbortSignal.timeout(20_000);
    const response = await request(new URL("/internal/" + path, origin), {
      method: "POST", headers: { "Content-Type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify(data), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error("Сервис тестовой оплаты временно недоступен.");
    return response.json();
  };
}

export function previewTarget(update, id) {
  const m = update.message, q = update.callback_query, c = update.my_chat_member;
  return (m?.chat?.type === "private" && m.chat.id === id && m.from?.id === id) ||
    (q?.message?.chat?.type === "private" && q.message.chat.id === id && q.from?.id === id) ||
    (c?.chat?.type === "private" && c.chat.id === id);
}

export function previewDirectoryName(method = "sbp") {
  if (!["sbp", "card"].includes(method)) throw new Error("Проверьте настройки предпросмотра PayKeeper.");
  return "paykeeper-demo-preview-883526910" + (method === "card" ? "-card" : "");
}

export function publicDemoNamespace({ paymentMode, courseMode, username, previewId, previewMethod }) {
  if (paymentMode !== "public-demo") return undefined;
  if (courseMode !== "learning" || username?.toLowerCase() !== "mycourseroombot" || previewId || previewMethod) {
    throw new Error("Проверьте настройки публичного демо PayKeeper.");
  }
  return "paykeeper-public-demo";
}

export function privateSandboxNamespace({ paymentMode, courseMode, previewId, previewMethod, terminalMode, terminal, login, password, confirmed, pstype }) {
  if (paymentMode !== "sandbox") return undefined;
  if (courseMode !== "learning" || previewId || previewMethod || terminalMode !== "sandbox" || confirmed !== "1" || !login?.trim() || !password?.trim() || (pstype && !/^[A-Za-z0-9_-]{1,64}$/.test(pstype))) throw new Error("Проверьте настройки выделенного тестового терминала PayKeeper.");
  let url;
  try { url = new URL(terminal); } catch { throw new Error("Проверьте адрес тестового терминала PayKeeper."); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || ["demo.paykeeper.ru", "testgw.paykeeper.ru"].includes(url.hostname)) throw new Error("Проверьте адрес тестового терминала PayKeeper.");
  return "paykeeper-private-sandbox-v2-" + createHash("sha256").update(url.origin).digest("hex");
}

export function sandboxFiscalProfile(value, confirmedPrivateSandbox) {
  if (!value) return undefined;
  if (!confirmedPrivateSandbox || value !== "service_full_no_vat") throw new Error("Проверьте настройки фискального профиля PayKeeper.");
  return value;
}

function isolatedDirectory(stateDir, name) {
  const dir = join(stateDir, name);
  try {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, ".preview"), name + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o077) || readFileSync(join(dir, ".preview"), "utf8") !== name + "\n") throw new Error("Проверьте настройки каталога предпросмотра.");
  return dir;
}

export async function run(signal, { request = fetch, healthPort } = {}) {
  const contract = loadContract();
  if (request !== fetch && process.env.TELEGRAM_BOT_TOKEN !== "123456:synthetic_test_token") throw new Error("Проверьте настройки тестового транспорта.");
  const demoId = process.env.PAYKEEPER_DEMO_PREVIEW_TELEGRAM_ID;
  if (demoId && demoId !== "883526910") throw new Error("Проверьте настройки предпросмотра PayKeeper.");
  const demoMethod = process.env.PAYKEEPER_DEMO_PREVIEW_METHOD || "sbp";
  if (demoId) previewDirectoryName(demoMethod);
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const username = process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, "");
  const stateFile = process.env.TELEGRAM_STATE_FILE || "var/telegram-offset.json";
  const publicNamespace = publicDemoNamespace({ paymentMode: process.env.LEARNING_PAYMENT_MODE, courseMode: process.env.TELEGRAM_COURSE_MODE || "off",
    username, previewId: demoId, previewMethod: process.env.PAYKEEPER_DEMO_PREVIEW_METHOD });
  const privateNamespace = privateSandboxNamespace({ paymentMode: process.env.LEARNING_PAYMENT_MODE, courseMode: process.env.TELEGRAM_COURSE_MODE || "off", previewId: demoId, previewMethod: process.env.PAYKEEPER_DEMO_PREVIEW_METHOD, terminalMode: process.env.PAYKEEPER_TERMINAL_MODE, terminal: process.env.PAYKEEPER_TERMINAL_URL, login: process.env.PAYKEEPER_API_LOGIN, password: process.env.PAYKEEPER_API_PASSWORD, confirmed: process.env.PAYKEEPER_SANDBOX_CONFIRMED, pstype: process.env.PAYKEEPER_SANDBOX_PSTYPE });
  const liveTest = contract?.paymentMode === "paykeeper-live-test" ? validateLiveTest(contract, process.env) : undefined;
  if (!liveTest && (process.env.PAYKEEPER_LIVE_TEST_RUN_ID !== undefined || process.env.PAYKEEPER_LIVE_TEST_GUEST_ID !== undefined || process.env.PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID !== undefined)) throw new Error("Проверьте настройки реального платёжного теста.");
  const live = contract?.paymentMode === "paykeeper-live" ? validateLive(contract, process.env) : undefined;
  if (!live && process.env.PAYKEEPER_LIVE_CONFIRMED !== undefined) throw new Error("Проверьте настройки реальной оплаты.");
  const fiscalProfile = sandboxFiscalProfile(process.env.PAYKEEPER_FISCAL_PROFILE, Boolean(privateNamespace || liveTest || live));
  const simulatedPayment = contract?.environment === "staging" && contract.courseMode === "learning" && contract.paymentMode === "simulated" && process.env.LEARNING_PAYMENT_MODE === "simulated";
  if (process.env.LEARNING_PAYMENT_MODE && !publicNamespace && !privateNamespace && !simulatedPayment && !liveTest && !live) throw new Error("Проверьте режим оплаты.");
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token) || !username || !/^[A-Za-z0-9_]+$/.test(username)) {
    throw new Error("Нужны TELEGRAM_BOT_TOKEN и TELEGRAM_BOT_USERNAME в .env.");
  }
  const localApi = process.env.TELEGRAM_LOCAL_API === "1";
  const call = telegramClient(token, contract ? undefined : signal, request, localApi);
  const pollCall = contract ? telegramClient(token, signal, request, localApi) : call;
  const bot = await call("getMe");
  verifyBot(contract, bot);
  if (bot?.username?.toLowerCase() !== username.toLowerCase()) {
    throw new Error("Токен относится к другому Telegram-боту.");
  }
  if ((await call("getWebhookInfo")).url) {
    throw new Error("Для бота уже настроен webhook. Long polling оставлен выключенным.");
  }
  const payload = readFileSync(new URL("../assets/demo.mp4", import.meta.url));
  const mode = process.env.TELEGRAM_COURSE_MODE || "off";
  const order = process.env.COURSE_ORDER || "all";
  const author = process.env.TELEGRAM_AUTHOR_USERNAME?.trim().replace(/^@/, "");
  if (!["off", "demo", "preview", "sandbox", "learning"].includes(mode) || !["all", "sequential"].includes(order) || (author && !/^[A-Za-z0-9_]{5,32}$/.test(author))) {
    throw new Error("Проверьте настройки TELEGRAM_COURSE_MODE, COURSE_ORDER и TELEGRAM_AUTHOR_USERNAME.");
  }
  const paidDemo = mode === "demo" ? new Blob([readFileSync(new URL("../assets/paid.mp4", import.meta.url))], { type: "video/mp4" }) : undefined;
  const sandbox = mode === "sandbox";
  const preview = mode === "preview";
  const learning = mode === "learning";
  if (demoId && (mode !== "learning" || username.toLowerCase() !== "mycourseroombot")) throw new Error("Проверьте настройки предпросмотра PayKeeper.");
  const release = sandbox || preview || learning;
  const requestSandbox = sandbox ? sandboxRequest(process.env.COURSE_INTERNAL_URL, process.env.COURSE_INTERNAL_KEY, signal) : undefined;
  const media = release ? bindVerifiedMedia(contract, releaseMedia(process.env.COURSE_MEDIA_DIR, !learning && process.env.COURSE_USE_FIXTURES === "1", localApi)) : undefined;
  if ((preview || learning) && releaseLessons.some(({ id }) => !media.has(id))) {
    throw new Error("Проверьте настройки каталога. Для предпросмотра нужны шесть видео.");
  }
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const stateDir = dirname(stateFile);
  const liveTesterIds = liveTest ? new Set([liveTest.id]) : undefined;
  if (liveTest?.testerId !== undefined) liveTesterIds.add(liveTest.testerId);
  const liveNamespace = liveTest ? "paykeeper-live-test-v1-" + createHash("sha256").update(`${bot.id}:${liveTest.id}:${liveTest.origin}`).digest("hex") : undefined;
  const runNamespace = liveTest?.runId !== undefined ? "paykeeper-live-test-run-v1-" + createHash("sha256").update(JSON.stringify([liveNamespace, liveTest.runId])).digest("hex") : liveNamespace;
  const productionNamespace = live ? "paykeeper-live-v1-" + createHash("sha256").update(`${bot.id}:${live.origin}`).digest("hex") : undefined;
  const isolatedName = productionNamespace || runNamespace || publicNamespace || privateNamespace || (simulatedPayment ? "learning-simulated-staging-v1" : undefined);
  const learningStateDir = isolatedName ? isolatedDirectory(stateDir, isolatedName) : stateDir;
  const liveQueueDir = liveTest ? isolatedDirectory(stateDir, liveNamespace) : undefined;
  const navigation = openNavigation(join(learningStateDir, "telegram-navigation.sqlite"), bot.id);
  let courseStore;
  let learningApp;
  let paymentServer, closePaymentServer;
  let stopWorker;
  let demoApp, demoNavigation, stopDemoWorker, health, updateQueue, ownerIds = new Set();
  try {
    if (learning) {
      const { createLearningApplication } = await import("./learning/app.mjs");
      const { createLegalDocuments } = await import("./learning/legal.mjs");
      const legalDocuments = createLegalDocuments(contract, process.env.TELEGRAM_DEPLOY_CONTRACT);
      const adminIds = new Set((process.env.LEARNING_ADMIN_IDS || "").split(",").map((value) => Number(value.trim())).filter((id) => Number.isSafeInteger(id) && id > 0));
      ownerIds = learningOwnerIds(process.env.LEARNING_OWNER_IDS);
      const notifications = learningNotificationSettings(process.env.LEARNING_REMINDERS);
      const secret = process.env.LEARNING_SECRET;
      if (!/^[a-f0-9]{64}$/i.test(secret ?? "")) throw new Error("Нужны 32 случайных байта в hex в LEARNING_SECRET.");
      let payment, config;
      if (publicNamespace) {
        const { paykeeperPublicDemoClient } = await import("./paykeeper.mjs");
        payment = { mode: "public-demo", method: "card", terminal: "https://demo.paykeeper.ru", client: paykeeperPublicDemoClient(bot.username) };
        config = { environment: "learning-public-demo" };
        console.log("Изолированное публичное демо PayKeeper включено для всех аккаунтов.");
      } else if (live) {
        const { paykeeperLearningLiveClient } = await import("./paykeeper.mjs");
        const terminal = process.env.PAYKEEPER_TERMINAL_URL;
        const client = paykeeperLearningLiveClient({ terminal, login: process.env.PAYKEEPER_API_LOGIN, password: process.env.PAYKEEPER_API_PASSWORD, botUsername: bot.username, timeZone: process.env.PAYKEEPER_TIMEZONE, fiscalProfile });
        payment = { mode: "paykeeper-live", method: "", terminal, client, fiscalProfile, sbpEnabled: process.env.LEARNING_PAYKEEPER_SBP === "1" };
        config = { environment: "paykeeper-live" };
      } else if (liveTest) {
        const { paykeeperLearningLiveTestClient } = await import("./paykeeper.mjs");
        const terminal = process.env.PAYKEEPER_TERMINAL_URL;
        const client = paykeeperLearningLiveTestClient({ terminal, login: process.env.PAYKEEPER_API_LOGIN, password: process.env.PAYKEEPER_API_PASSWORD, botUsername: bot.username, timeZone: process.env.PAYKEEPER_TIMEZONE, fiscalProfile });
        payment = { mode: "paykeeper-live-test", method: "", terminal, client, fiscalProfile, allowedOwner: liveTest.id, additionalAllowedOwner: liveTest.testerId, sbpEnabled: process.env.LEARNING_PAYKEEPER_SBP === "1" };
        config = { environment: "paykeeper-live-test", standardPrice: 10000, amdPrice: 10000 };
      } else if (process.env.LEARNING_PAYMENT_MODE && !simulatedPayment) {
        const { paykeeperLearningSandboxClient } = await import("./paykeeper.mjs");
        const terminal = process.env.PAYKEEPER_TERMINAL_URL;
        const client = paykeeperLearningSandboxClient({ terminal, login: process.env.PAYKEEPER_API_LOGIN, password: process.env.PAYKEEPER_API_PASSWORD,
          botUsername: bot.username, timeZone: process.env.PAYKEEPER_TIMEZONE, pstype: process.env.PAYKEEPER_SANDBOX_PSTYPE, fiscalProfile });
        payment = { mode: "sandbox", method: process.env.PAYKEEPER_SANDBOX_PSTYPE || "", terminal, client, secret: process.env.PAYKEEPER_POST_SECRET, fiscalProfile };
        config = { environment: "learning-sandbox" };
      }
      if (simulatedPayment) config = { environment: "learning-simulated-staging" };
      learningApp = createLearningApplication(join(learningStateDir, "telegram-learning-" + bot.id + ".sqlite"), {
        secret, botId: bot.id, username: bot.username, media, legalDocuments, adminIds, ownerIds, enabled: notifications.marketingEnabled, remindersEnabled: notifications.remindersEnabled, payment, config, simulatedPayment,
        excludedRecipient: demoId ? Number(demoId) : undefined,
      });
      if (demoId) {
        const demoName = previewDirectoryName(demoMethod);
        const demoDir = isolatedDirectory(stateDir, demoName);
        const { paykeeperDemoClient } = await import("./paykeeper.mjs");
        demoNavigation = openNavigation(join(demoDir, "telegram-navigation.sqlite"), bot.id);
        demoApp = createLearningApplication(join(demoDir, "telegram-learning-" + bot.id + ".sqlite"), {
          secret, botId: bot.id, username: bot.username, media, adminIds: new Set(), enabled: false,
          payment: { mode: "demo-preview", method: demoMethod, terminal: "https://demo.paykeeper.ru", client: paykeeperDemoClient(bot.username, fetch, demoMethod) },
          config: { standardPrice: 1000, amdPrice: 1000, environment: "learning-sandbox" },
        });
        console.log("Изолированный PayKeeper demo preview включён для 883526910, метод: " + demoMethod + ".");
      }
      if (payment?.secret) {
        const { createLearningPaymentServer } = await import("./learning/payment-server.mjs");
        paymentServer = createLearningPaymentServer(learningApp.payments);
        await new Promise((resolve, reject) => { paymentServer.once("error", reject); paymentServer.listen(Number(process.env.PAYKEEPER_PORT || 8090), callbackListenHost(contract), resolve); });
        closePaymentServer = closeServerOnAbort(paymentServer, signal);
      }
    }
    if (preview || mode === "demo") {
      const database = preview ? "telegram-preview-" : "telegram-course-";
      courseStore = openStore(join(stateDir, database + bot.id + ".sqlite"), {
        sequential: order === "sequential", singleEnrollment: true,
        ...(preview ? { catalog: releaseLessons, price: coursePrice } : {}),
      });
    }
    const courseFlow = learning ? learningApp.handle : sandbox ? async (chat, action, input) => {
      try { return await requestSandbox("screen", { chat, action, input }); }
      catch {
        return { text: "Сервис курса временно недоступен. Попробуйте открыть «Мой курс» чуть позже.", reply_markup: goBack };
      }
    } : courseStore && telegramCourse(courseStore, bot.username, author, { release: preview, media, price: coursePrice });
    const allowedCall = liveTest ? (method, params, timeout) => {
      const recipient = params instanceof FormData ? params.get("chat_id") : params?.chat_id;
      if (recipient != null && !liveTesterIds.has(Number(recipient))) throw new Error("Реальная оплата доступна только участникам теста.");
      return call(method, params, timeout);
    } : call;
    const restrictedCall = learning ? ownerScreenDiagnostics(allowedCall, ownerIds) : allowedCall;
    const handle = telegramDialog(restrictedCall, bot.username, new Blob([payload], { type: "video/mp4" }), navigation, { courseFlow, paidDemo, media, release, localApi, learning, retireTemporary: learningApp?.outbox.retireTemporary, isFamilyNotice: learningApp?.isFamilyNotice, isInvoiceNotice: learningApp?.isInvoiceNotice, isPaymentCheck: learningApp?.isPaymentCheck, checkPayment: learningApp?.checkPayment, traceOwnerEvent: restrictedCall.trace });
    const demoCall = (method, params, timeout) => {
      const recipient = params instanceof FormData ? params.get("chat_id") : params?.chat_id;
      if (recipient != null && String(recipient) !== demoId) throw new Error("Предпросмотр ограничен одним чатом.");
      return call(method, params, timeout);
    };
    const demoHandle = demoApp && telegramDialog(demoCall, bot.username, new Blob([payload], { type: "video/mp4" }), demoNavigation, {
      courseFlow: demoApp.handle, media, release: true, localApi, learning: true, retireTemporary: demoApp.outbox.retireTemporary, isInvoiceNotice: demoApp.isInvoiceNotice, isPaymentCheck: demoApp.isPaymentCheck, checkPayment: demoApp.checkPayment,
    });
    const allowedLiveUpdate = update => [...liveTesterIds].some(id => privateUpdateFor(update, id)) ||
      (liveTest.guestId !== undefined && privateUpdateFor(update, liveTest.guestId));
    const guestNavigation = new Map();
    const queueStateFile = liveTest ? join(liveQueueDir, "telegram-offset.json") : live ? join(learningStateDir, "telegram-offset.json") : stateFile;
    updateQueue = openUpdateQueue(join(liveTest ? liveQueueDir : live ? learningStateDir : stateDir, "telegram-updates-" + bot.id + ".sqlite"), bot.id, readOffset(queueStateFile, bot.id), liveTest ? { acceptUpdate: allowedLiveUpdate } : undefined);
    updateQueue.start(async (update) => {
      try {
        if (liveTest && !allowedLiveUpdate(update)) return;
        if (liveTest?.guestId && privateUpdateFor(update, liveTest.guestId)) {
          const guestCall = guestOutbound(call, liveTest.guestId, update.callback_query?.id);
          const guestHandle = telegramDialog(guestCall, bot.username, new Blob([payload], { type: "video/mp4" }), guestNavigation, { courseFlow: guestFlow(media), media, release: true, localApi, learning: true });
          await guestHandle(update);
          return;
        }
        const touchesDemo = demoHandle && (update.message?.chat?.id === Number(demoId) || update.callback_query?.message?.chat?.id === Number(demoId) || update.my_chat_member?.chat?.id === Number(demoId));
        if (touchesDemo) { if (previewTarget(update, Number(demoId))) await demoHandle(update); }
        else await handle(update);
      } catch (error) {
        if (!(error instanceof TelegramError) || ![400, 403, 413].includes(error.status)) throw error;
        console.warn("Telegram отклонил ответ: HTTP " + error.status + ".");
      }
    });
    await syncTelegramCommands(call, { release, contract, username: bot.username, liveTest, ownerIds });
    if (learningApp) stopWorker = learningApp.startWorker(restrictedCall);
    if (demoApp) stopDemoWorker = demoApp.startWorker(demoCall);

    if (contract) {
      health = await startHealth(healthPort ?? Number(process.env.TELEGRAM_HEALTH_PORT || 8082));
      signal.addEventListener("abort", () => health.drain(), { once: true });
    }
    let ready = false;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        await updateQueue.prepareFetch(signal);
        if (signal.aborted) return;
        let updates;
        try {
          updates = await pollCall("getUpdates", { offset: updateQueue.offset(), limit: Math.min(100, 200 - updateQueue.count()), timeout: 25, allowed_updates: learning
            ? ["message", "callback_query", "my_chat_member"] : ["message", "callback_query"] }, 40000);
        } catch (error) {
          if (signal.aborted && error instanceof TelegramError && error.status === 0) return;
          throw error;
        }
        if (signal.aborted) return;
        health?.poll();
        if (!ready) {
          console.log("Long polling работает для @" + bot.username + ".");
          ready = true;
        }
        const acceptedOffset = updateQueue.accept(updates);
        writeOffset(queueStateFile, bot.id, acceptedOffset);
        if (requestSandbox) {
          try {
            for (const notice of await requestSandbox("pending-notifications")) {
              const chat = /^tg:(\d+)$/.exec(notice.account_id);
              if (!chat) continue;
              try {
                await call("sendMessage", { chat_id: Number(chat[1]),
                  text: "Тестовая оплата подтверждена. Курс открыт. Отправьте /course, чтобы открыть уроки или пригласить ребёнка.", protect_content: true });
              } catch (error) {
                if (error.status !== 403) throw error;
              }
              await requestSandbox("ack-notification", { order: notice.order_id });
            }
          } catch {
            console.warn("Не удалось обработать очередь подтверждений PayKeeper.");
          }
        }
        backoff = 1000;
      } catch (error) {
        if (signal.aborted) throw error;
        if (!(error instanceof TelegramError) || ![0, 429, 500, 502, 503, 504].includes(error.status)) throw error;
        console.warn(error.message);
        try {
          await delay(Math.max(backoff, (error.retryAfter || 0) * 1000), undefined, { signal });
        } catch (abort) {
          if (signal.aborted) return;
          throw abort;
        }
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  } finally {
    health?.drain();
    await cleanupAll([
      () => updateQueue?.stop(), () => updateQueue?.close(),
      stopDemoWorker, stopWorker, closePaymentServer, () => health?.close(),
      () => demoApp?.close(), () => demoNavigation?.close(), () => learningApp?.close(),
      () => courseStore?.close(), () => navigation.close(),
    ]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  let cancelShutdownDeadline;
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
    controller.abort();
    if (process.env.TELEGRAM_DEPLOY_CONTRACT) {
      cancelShutdownDeadline = armShutdownDeadline(() => { console.error("Превышено время остановки Telegram-процесса."); process.exit(1); });
    }
  });
  run(controller.signal).catch((error) => {
    console.error(error instanceof TelegramError ? error.message :
      error.constructor === Error && /^(Нужны |Токен относится|Для бота уже|Проверьте настройки)/.test(error.message)
        ? error.message : "Запуск Telegram-процесса завершился с ошибкой.");
    process.exitCode = 1;
  }).finally(() => cancelShutdownDeadline?.());
}
