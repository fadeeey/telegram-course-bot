import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { releaseLessons } from "./course-release.mjs";
import { internalAuthorization } from "./identity.mjs";
import { paykeeperClient } from "./paykeeper.mjs";
import { releaseMedia } from "./release-media.mjs";
import { sandboxPayments } from "./sandbox-payments.mjs";
import { AppError, openStore } from "./store.mjs";
import { telegramCourse } from "./telegram-course.mjs";

const webhook = "/payments/paykeeper/notify";

async function body(request, type) {
  if (request.headers["content-type"]?.split(";")[0] !== type) throw new AppError(415, "Неверный тип запроса.");
  const parts = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > 16384) throw new AppError(413, "Запрос слишком большой.");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function jsonBody(request) {
  const raw = await body(request, "application/json");
  let value;
  try { value = JSON.parse(raw); }
  catch { throw new AppError(400, "Неверный JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(400, "Неверный объект запроса.");
  return value;
}

export function createSandboxApp({ dbPath, key, secret, client, username, author, media, price, now = Date.now,
  sequential = false, sweepInterval = 0 }) {
  if (!/^[a-f0-9]{64}$/.test(key ?? "") || !secret || !/^[A-Za-z0-9_]{5,32}$/.test(username ?? "") ||
      !Number.isSafeInteger(price) || price <= 0 || !client) throw new Error("Проверьте настройки тестового терминала.");
  const store = openStore(dbPath, { now, sequential, singleEnrollment: true, catalog: releaseLessons, price, externalPayments: true });
  const payments = sandboxPayments(store, client, secret, { now });
  const flow = telegramCourse(store, username, author, { payments, media, price });
  let sweep;
  const timer = sweepInterval && setInterval(() => {
    if (sweep) return;
    sweep = payments.sweep().catch(() => console.warn("Сверка тестовых платежей прервалась.")).finally(() => { sweep = undefined; });
  }, sweepInterval).unref();

  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    function reply(status, value) {
      const text = typeof value === "string";
      response.writeHead(status, { "Content-Type": (text ? "text/plain" : "application/json") + "; charset=utf-8" });
      response.end(text ? value : JSON.stringify(value));
    }
    try {
      const path = request.url;
      if (request.method === "GET" && path === "/healthz") return reply(200, { status: "ok", mode: "sandbox" });
      if (request.method !== "POST") throw new AppError(404, "Маршрут недоступен.");
      if (path === webhook) {
        const form = new URLSearchParams(await body(request, "application/x-www-form-urlencoded"));
        return reply(200, await payments.notify(form));
      }
      if (!internalAuthorization(request.headers.authorization, key)) throw new AppError(403, "Сервис не авторизован.");
      const data = await jsonBody(request);
      if (path === "/internal/screen") {
        if (!Number.isSafeInteger(data.chat) || data.chat <= 0 || typeof data.action !== "string" || data.action.length > 64 ||
            (data.input !== undefined && (typeof data.input !== "string" || data.input.length > 400))) {
          throw new AppError(400, "Неверные параметры экрана.");
        }
        return reply(200, await flow(data.chat, data.action, data.input) ?? null);
      }
      if (path === "/internal/pending-notifications") return reply(200, store.pendingNotifications());
      if (path === "/internal/ack-notification" && typeof data.order === "string" && /^[a-f0-9-]{36}$/.test(data.order)) {
        store.acknowledgeNotification(data.order);
        return reply(200, true);
      }
      throw new AppError(404, "Маршрут недоступен.");
    } catch (error) {
      const status = error instanceof AppError ? error.status : 500;
      if (status === 500) console.error("Ошибка сервиса тестовой оплаты.");
      if (!response.headersSent) reply(status, status === 500 ? "Попробуйте ещё раз." : error.message);
      else response.destroy();
    }
  });
  server.once("close", () => {
    if (timer) clearInterval(timer);
    if (sweep) void sweep.finally(() => store.close());
    else store.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (env.PAYKEEPER_TERMINAL_MODE !== "sandbox" || !env.PAYKEEPER_TERMINAL_URL) throw new Error("Требуется выделенный тестовый терминал PayKeeper.");
  const username = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, "");
  const author = env.TELEGRAM_AUTHOR_USERNAME?.trim().replace(/^@/, "");
  if (author && !/^[A-Za-z0-9_]{5,32}$/.test(author)) throw new Error("Неверный контакт автора.");
  const client = paykeeperClient({ terminal: env.PAYKEEPER_TERMINAL_URL, login: env.PAYKEEPER_API_LOGIN,
    password: env.PAYKEEPER_API_PASSWORD, botUsername: username, timeZone: env.PAYKEEPER_TIMEZONE });
  const app = createSandboxApp({ dbPath: env.PAYKEEPER_DB ?? "var/paykeeper-sandbox.sqlite",
    key: env.COURSE_INTERNAL_KEY, secret: env.PAYKEEPER_POST_SECRET, username, author, client,
    media: releaseMedia(env.COURSE_MEDIA_DIR, env.COURSE_USE_FIXTURES === "1", env.TELEGRAM_LOCAL_API === "1"),
    price: Number(env.PAYKEEPER_TEST_AMOUNT_KOPECKS), sequential: env.COURSE_ORDER === "sequential", sweepInterval: 30_000 });
  app.listen(Number(env.PAYKEEPER_PORT || 8090), env.PAYKEEPER_HOST || "127.0.0.1", () => console.log("Тестовый сервис PayKeeper запущен."));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => app.close());
}
