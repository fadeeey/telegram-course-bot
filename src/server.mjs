import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppError, openStore } from "./store.mjs";
import { internalAuthorization, mailpitDelivery, openIdentity } from "./identity.mjs";
import { acceptPaykeeperNotice } from "./paykeeper.mjs";

const demoVideo = fileURLToPath(new URL("../assets/demo.mp4", import.meta.url));
const paidVideo = fileURLToPath(new URL("../assets/paid.mp4", import.meta.url));
const accounts = new Map([
  ["parent", { name: "Родитель", role: "adult" }],
  ["child", { name: "Ребёнок", role: "child" }],
  ["child-2", { name: "Другой детский профиль", role: "child" }],
]);
const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));

const form = (action, label, fields = "") =>
  '<form method="post" action="' + action + '">' + fields + '<button>' + escape(label) + "</button></form>";
const hidden = (name, value) => '<input type="hidden" name="' + name + '" value="' + escape(value) + '">';
const link = (path, label) => '<a href="' + path + '">' + escape(label) + "</a>";
const paymentDemo = { name: "payment_demo_session", path: "/paykeeper-demo" };
const paykeeperDemoOrigin = "https://demo.paykeeper.ru";
const contentPolicy = "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function page(response, title, body, status = 200) {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
body{font:1.05rem/1.55 system-ui,sans-serif;margin:3rem auto;padding:0 1rem;max-width:44rem;color:#172336;background:#fafbfc}
nav{display:flex;flex-wrap:wrap;gap:1rem;margin-bottom:2rem} h1{line-height:1.2} a{color:#175b91}
button{background:#18527b;color:#fff;border:0;border-radius:.4rem;padding:.6rem .9rem;font:inherit;cursor:pointer}
form{margin:.8rem 0} label{display:block} input:not([type=hidden]){font:inherit;padding:.35rem;margin:.4rem 0}
video{width:100%;background:#172336} li{margin:.55rem 0} small{color:#45546a}
.checkout{background:#fff;border:1px solid #d8e0e8;border-radius:.85rem;padding:clamp(1rem,4vw,1.8rem);margin:1rem 0}
.checkout p:first-child{margin-top:0}.checkout fieldset{border:1px solid #d8e0e8;border-radius:.55rem;padding:.65rem 1rem;margin:1rem 0}
.checkout input[type=radio]{margin-right:.55rem;accent-color:#18527b}.checkout label{padding:.35rem 0;cursor:pointer}
.checkout-actions{display:flex;flex-wrap:wrap;gap:.55rem}.checkout button.secondary{color:#18527b;background:#eef4f8}
.checkout output{display:block;margin:1rem 0;padding:.65rem .85rem;border-radius:.4rem;background:#fff1dc;color:#6b3d05}
button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid #287bad;outline-offset:3px}
</style>
<main><nav>${link("/", "Локальный курс")}${link("/demo", "Бесплатный урок")}${link("/course", "Мой курс")}${link("/help", "Помощь")}</nav>
<h1>${escape(title)}</h1>${body}</main></html>`);
}

function redirect(response, location) {
  response.writeHead(303, { Location: location });
  response.end();
}

async function readForm(request) {
  const type = String(request.headers["content-type"] || "").split(";")[0].trim();
  if (type !== "application/x-www-form-urlencoded") throw new AppError(415, "Ожидалась форма.");
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 8192) throw new AppError(413, "Форма слишком большая.");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function cookie(request, name = "course_session") {
  const entry = String(request.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([A-Za-z0-9_-]{32})(?:;|$)"));
  return entry?.[1];
}

function sessionCookie(response, value, maxAge = 86400, { name = "course_session", path = "/" } = {}) {
  response.setHeader("Set-Cookie", name + "=" + value + "; Path=" + path + "; HttpOnly; SameSite=Strict; Max-Age=" + maxAge);
}

function validateRequest(request) {
  const host = String(request.headers.host || "");
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)) {
    throw new AppError(400, "Демо доступно по локальному адресу.");
  }
  if (!request.url?.startsWith("/") || request.url.startsWith("//")) throw new AppError(400, "Некорректный адрес.");
  return request.method === "POST" && Boolean(request.headers.origin) && request.headers.origin !== "http://" + host;
}

function media(request, response, file) {
  const { size } = statSync(file);
  response.setHeader("Content-Type", "video/mp4");
  response.setHeader("Accept-Ranges", "bytes");
  let start = 0;
  let end = size - 1;
  if (request.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
    if (range && range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range && range[2] && Number(range[2]) > 0) {
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = size;
    }
    if (start >= size || start > end) {
      response.writeHead(416, { "Content-Range": "bytes */" + size });
      response.end();
      return;
    }
    response.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + size);
  }
  response.setHeader("Content-Length", end - start + 1);
  response.writeHead(request.headers.range ? 206 : 200);
  if (request.method === "HEAD") response.end();
  else {
    const stream = createReadStream(file, { start, end });
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    stream.pipe(response);
  }
}

function demoSignIn(next = "") {
  return Array.from(accounts, ([id, account]) =>
    form("/demo/sign-in", account.name, hidden("account", id) + hidden("next", next))).join("");
}

const emailField = '<label>Почта <input name="email" type="email" maxlength="254" autocomplete="email" required></label>';
const codeField = '<label>Одноразовый код <input name="code" maxlength="64" autocomplete="one-time-code" required></label>';

function demoPaymentForm(path, order, result, proof = "") {
  const message = result === "declined" ? "Тестовый платёж отклонён. Можно попробовать снова."
    : result === "canceled" ? "Тестовая оплата отменена. Счёт можно открыть снова." : "";
  return '<section class="checkout"><p><strong>Тестовая сумма ' + escape(new Intl.NumberFormat("ru-RU").format(order.amount / 100)) +
    ' ₽</strong><br><small>Деньги не списываются. Реквизиты карты и телефон не нужны.</small></p>' +
    (message ? '<output role="status">' + escape(message) + '</output>' : "") +
    '<form method="post" action="' + path + '/pay">' + proof + '<fieldset><legend>Способ оплаты</legend>' +
    '<label><input type="radio" name="channel" value="card" checked>Тестовая карта</label>' +
    '<label><input type="radio" name="channel" value="sbp">Имитация СБП</label></fieldset>' +
    '<div class="checkout-actions"><button name="result" value="success">Имитировать оплату</button>' +
    '<button class="secondary" name="result" value="declined">Имитировать отказ</button>' +
    '<button class="secondary" name="result" value="canceled">Отменить</button></div></form>' +
    '<small>Заказ ' + escape(order.id) + '</small></section>';
}

export function createApp({ dbPath = "var/demo.sqlite", sequential = false, now, identity } = {}) {
  const store = openStore(dbPath, { sequential, now });
  const identities = identity && openIdentity(identity.file ?? join(dirname(dbPath), "identity.sqlite"), { now });
  const demoSecret = randomBytes(32).toString("hex");
  const formSecret = randomBytes(32);
  const clock = now ?? Date.now;

  function signDemoForm(path, payload) {
    return createHmac("sha256", formSecret).update(path + "\n" + payload).digest("hex");
  }

  function demoFormField(path, session) {
    const payload = (clock() + 15 * 60_000) + "." + (session ?? "-");
    return hidden("proof", payload + "." + signDemoForm(path, payload));
  }

  function demoFormSession(path, fields, session) {
    const values = fields.getAll("proof");
    const parsed = values.length === 1 && /^(\d{1,16})\.(-|[A-Za-z0-9_-]{32})\.([a-f0-9]{64})$/.exec(values[0]);
    if (!parsed || Number(parsed[1]) <= clock() || (session && session !== parsed[2]) ||
        !timingSafeEqual(Buffer.from(parsed[3], "hex"), Buffer.from(signDemoForm(path, parsed[1] + "." + parsed[2]), "hex"))) {
      throw new AppError(403, "Откройте демоформу заново и повторите действие.");
    }
    return parsed[2] === "-" ? undefined : parsed[2];
  }

  function showCheckout(response, path, order, result, session) {
    const back = session ? paymentDemo.path : "/course";
    if (order.status === "refunded") {
      if (session) {
        page(response, "Тестовый возврат", "<p>Возврат подтверждён. Доступ к курсу закрыт.</p><p>" + link(back, "К демоформе") + "</p>");
      } else redirect(response, back);
      return;
    }
    const body = order.status === "paid"
      ? "<p>Тестовый платёж подтверждён. Доступ к курсу открыт.</p><p>" + link(back, session ? "К демоформе" : "Мой курс") + "</p>"
      : demoPaymentForm(path, order, result, session ? demoFormField(path + "/pay", session) : "");
    page(response, "Тестовая оплата", body);
  }

  async function simulatePayment(order, channel) {
    const attempt = store.paymentAttempt(order.owner_id, order.id);
    const paymentId = "demo-" + attempt.id;
    const amount = (order.amount / 100).toFixed(2);
    const signature = createHash("md5").update(paymentId + amount + order.owner_id + attempt.id + demoSecret).digest("hex");
    await acceptPaykeeperNotice(new URLSearchParams({
      id: paymentId, sum: amount, clientid: order.owner_id, orderid: attempt.id, key: signature, ps_id: channel,
    }), {
      secret: demoSecret, currency: order.currency, applyPayment: store.applyPayment,
      findAttempt: (id) => id === attempt.id
        ? { id, amount: order.amount, client: order.owner_id, currency: order.currency }
        : undefined,
    });
  }

  async function sendCode(proof, subject) {
    try {
      await identity.deliver({ email: proof.email, code: proof.code, subject });
    } catch (error) {
      identities.cancel(proof.digest);
      throw error;
    }
  }
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", contentPolicy + "; form-action 'self'");
    try {
      const method = request.method;
      if (identities && request.url === "/internal/telegram-handoff" && method === "POST") {
        if (request.headers.origin || !internalAuthorization(request.headers.authorization, identity.key)) {
          throw new AppError(403, "Сервис не авторизован.");
        }
        const data = await readForm(request);
        const code = identities.issueTelegram(data.get("telegram_id"));
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ code }));
        return;
      }

      const foreignForm = validateRequest(request);
      const requestUrl = new URL(request.url, "http://localhost");
      const { pathname } = requestUrl;
      const checkout = /^(\/checkout|\/paykeeper-demo\/checkout)\/([\w-]+)(?:\/(pay))?$/.exec(pathname);
      const standaloneCheckout = checkout?.[1] === paymentDemo.path + "/checkout";
      if (foreignForm && pathname !== paymentDemo.path && !(standaloneCheckout && checkout[3])) {
        throw new AppError(403, "Форма открыта с другого адреса.");
      }
      const session = cookie(request);
      const account = store.account(session);
      const linked = identities?.profile(account);
      const profile = linked ? { name: "Веб-профиль", role: "adult" } : accounts.get(account);
      function requireAccount(role) {
        if (!profile) throw new AppError(401, "Выберите тестовый профиль на главной странице.");
        if (role && profile.role !== role) throw new AppError(403, "Это действие доступно родителю.");
        if (linked && !linked.email) throw new AppError(403, "Подтвердите почту в веб-профиле.");
        return account;
      }

      function beginSession(owner) {
        store.signOut(session);
        sessionCookie(response, store.session(owner));
        redirect(response, "/profile");
      }

      if (identities && pathname === "/connect") {
        if (method === "GET") {
          page(response, "Вход в веб-профиль", '<p>Вставьте код из личного чата с ботом.</p>' +
            form("/connect", "Войти из Telegram", codeField) +
            '<p>' + link("/connect/email", "Войти по подтверждённой почте") + '</p>');
          return;
        }
        if (method === "POST") {
          const data = await readForm(request);
          beginSession(identities.redeemTelegram(data.get("code")));
          return;
        }
      }
      if (identities && pathname === "/connect/email") {
        if (method === "GET") {
          page(response, "Вход по почте", form("/connect/email", "Запросить код входа", emailField) +
            form("/connect/email/confirm", "Войти по коду", codeField));
          return;
        }
        if (method === "POST") {
          const data = await readForm(request);
          try {
            const proof = identities.requestEmailLogin(data.get("email"));
            if (proof) await sendCode(proof, "Вход в веб-профиль");
          } catch (error) {
            if (![429, 503].includes(error.status)) throw error;
          }
          page(response, "Вход по почте", "<p>Если этот адрес привязан к профилю, код можно найти в тестовой почте.</p>" +
            form("/connect/email/confirm", "Войти по коду", codeField) +
            "<p>" + link("/connect/email", "Запросить код снова") + "</p>");
          return;
        }
      }
      if (identities && method === "POST" && pathname === "/connect/email/confirm") {
        const data = await readForm(request);
        beginSession(identities.redeemEmailLogin(data.get("code")));
        return;
      }
      if (identities && method === "GET" && pathname === "/profile") {
        if (!linked) {
          redirect(response, "/connect");
          return;
        }
        const details = linked.email
          ? "<p>Почта подтверждена: " + escape(linked.email) + ".</p><p>" + link("/course", "Открыть тестовый курс") + "</p>"
          : "<p>Подтвердите почту для входа в этот же профиль.</p>" +
            form("/profile/email", "Отправить код", emailField) +
            form("/profile/email/confirm", "Подтвердить почту", codeField);
        page(response, "Веб-профиль", details + form("/profile/sign-out", "Выйти"));
        return;
      }
      if (identities && method === "POST" && pathname === "/profile/email") {
        const data = await readForm(request);
        const proof = identities.requestVerification(linked?.id, data.get("email"));
        await sendCode(proof, "Подтверждение почты");
        page(response, "Подтвердите почту", "<p>Код появился в тестовой почте. Вставьте его в форму.</p>" +
          form("/profile/email/confirm", "Подтвердить почту", codeField) +
          "<p>" + link("/profile", "К профилю") + "</p>");
        return;
      }
      if (identities && method === "POST" && pathname === "/profile/email/confirm") {
        const data = await readForm(request);
        identities.verifyEmail(linked?.id, data.get("code"));
        redirect(response, "/profile");
        return;
      }
      if (identities && method === "POST" && pathname === "/profile/sign-out") {
        store.signOut(session);
        sessionCookie(response, "", 0);
        redirect(response, "/connect");
        return;
      }

      if (method === "GET" && pathname === "/healthz") {
        response.writeHead(store.ready() ? 200 : 503, { "Content-Type": "application/json" });
        response.end('{"status":"ok","mode":"demo"}');
        return;
      }
      if (method === "GET" && pathname === "/") {
        const signedIn = profile
          ? "<p>Текущий профиль: " + escape(profile.name) + ".</p>" + form("/demo/sign-out", "Выйти")
          : "";
        page(response, "Локальный курс", '<p>Демонстрация маршрута семьи с тестовыми уроками и оплатой.</p>' +
          '<p>' + link("/demo", "Посмотреть бесплатный урок") + '</p>' +
          '<p>' + link(paymentDemo.path, "Открыть демоформу PayKeeper") + '</p>' +
          (identities ? '<p>' + link(linked ? "/profile" : "/connect", "Веб-профиль") + '</p>' : "") +
          signedIn + demoSignIn());
        return;
      }
      if (method === "POST" && pathname === "/demo/sign-in") {
        const data = await readForm(request);
        const next = data.get("next") || "";
        const chosen = data.get("account");
        if (!accounts.has(chosen)) throw new AppError(400, "Неизвестный тестовый профиль.");
        store.signOut(session);
        sessionCookie(response, store.session(chosen));
        redirect(response, /^\/invite\/[A-Za-z0-9_-]{32}$/.test(next) ? next : "/course");
        return;
      }
      if (method === "POST" && pathname === "/demo/sign-out") {
        store.signOut(session);
        sessionCookie(response, "", 0);
        redirect(response, "/");
        return;
      }
      if (method === "GET" && pathname === "/demo") {
        page(response, "Бесплатный урок", '<video controls preload="metadata" src="/media/demo.mp4"></video>' +
          "<p>Тестовый ролик. " + link("/course", "Перейти к курсу") + ".</p>");
        return;
      }
      if (method === "GET" && pathname === "/help") {
        page(response, "Помощь", "<p>В локальной сборке можно проверить оплату, приглашение ребёнка и просмотр через тестовые профили.</p>" +
          "<p>Из заказа можно восстановить просмотр через «Мой курс».</p>");
        return;
      }
      if ((method === "GET" || method === "HEAD") && pathname === "/media/demo.mp4") {
        media(request, response, demoVideo);
        return;
      }
      if (method === "GET" && pathname === "/course") {
        if (linked && !linked.email) {
          redirect(response, "/profile");
          return;
        }
        requireAccount();
        if (profile.role === "adult") {
          const order = store.orderFor(account);
          if (!order || order.status !== "paid") {
            const body = order?.status === "refunded"
              ? "<p>По этому заказу проведён возврат.</p>"
              : "<p>Бессрочный семейный доступ для родителя и одного ребёнка.</p>" +
                form("/course/buy", order ? "Продолжить тестовую оплату" : "Купить курс в тестовом режиме");
            page(response, "Мой курс", body);
            return;
          }
        }
        const { chapters, resume, completed } = store.courseFor(account);
        const list = chapters.map((chapter) => "<li>" + (chapter.available
          ? link("/lessons/" + chapter.id, chapter.title)
          : escape(chapter.title) + " · откроется после предыдущего урока") +
          (chapter.completed ? " · пройден" : "") + "</li>").join("");
        const intro = completed
          ? "<p>Курс завершён. К урокам можно вернуться в любое время.</p>"
          : "<p>" + link("/lessons/" + resume.id, "Продолжить") + "</p>";
        page(response, "Мой курс", intro + "<ol>" + list + "</ol>" +
          (profile.role === "adult" ? '<p>' + link("/family", "Управление семейным доступом") + '</p>' : ""));
        return;
      }
      if (method === "POST" && pathname === "/course/buy") {
        const order = store.checkout(requireAccount("adult"));
        redirect(response, order.status === "pending" ? "/checkout/" + order.id : "/course");
        return;
      }
      if (pathname === paymentDemo.path) {
        const savedSession = cookie(request, paymentDemo.name);
        const savedOwner = store.account(savedSession);
        const demoSession = savedOwner?.startsWith("checkout-demo-") ? savedSession : undefined;
        if (method === "POST") {
          const previous = demoFormSession(pathname, await readForm(request), demoSession);
          if (previous && !store.account(previous)?.startsWith("checkout-demo-")) {
            throw new AppError(403, "Откройте демоформу заново и повторите действие.");
          }
          const owner = "checkout-demo-" + randomUUID();
          const order = store.checkout(owner);
          store.signOut(previous);
          const nextSession = store.session(owner);
          sessionCookie(response, nextSession, undefined, paymentDemo);
          const path = paymentDemo.path + "/checkout/" + order.id;
          if (foreignForm) showCheckout(response, path, order, undefined, nextSession);
          else redirect(response, path);
          return;
        }
        if (method === "GET") {
          const previous = demoSession && store.orderFor(savedOwner);
          response.setHeader("Content-Security-Policy", contentPolicy + "; form-action 'self' " + paykeeperDemoOrigin);
          page(response, "Демоформа PayKeeper",
            '<section class="checkout"><h2>Тестовый заказ курса</h2><p>Попробуйте оплату, отказ или отмену.</p>' +
            form(paymentDemo.path, previous ? "Начать новый тестовый заказ" : "Начать тестовую оплату", demoFormField(pathname, previous ? demoSession : undefined)) +
            (previous ? '<p>' + link(paymentDemo.path + "/checkout/" + previous.id, "Открыть текущий заказ") + '</p>' : "") + '</section>' +
            '<section class="checkout"><h2>Официальный демошлюз</h2><p>Откроется тестовая форма PayKeeper с условной суммой 100 ₽.</p>' +
            '<form method="post" target="_blank" rel="noopener noreferrer" action="' + paykeeperDemoOrigin + '/create/">' +
            hidden("sum", "100.00") + hidden("service_name", "Демонстрационная оплата курса") +
            '<button class="secondary">Открыть шлюз PayKeeper</button></form></section>');
          return;
        }
      }
      if (checkout) {
        const [, prefix, id, action] = checkout;
        const demoSession = standaloneCheckout ? cookie(request, paymentDemo.name) : undefined;
        const demoFields = standaloneCheckout && method === "POST" && action ? await readForm(request) : undefined;
        const checkoutSession = demoFields ? demoFormSession(pathname, demoFields, demoSession) : demoSession;
        const owner = standaloneCheckout ? store.account(checkoutSession) : requireAccount("adult");
        if (standaloneCheckout && !owner?.startsWith("checkout-demo-")) throw new AppError(401, "Начните заказ с демоформы PayKeeper.");
        const order = store.ownerOrder(owner, id);
        const checkoutPath = prefix + "/" + order.id;
        const embeddedPost = standaloneCheckout && (foreignForm || !demoSession);

        function afterCheckoutPost(result) {
          if (embeddedPost) showCheckout(response, checkoutPath, store.ownerOrder(owner, id), result, checkoutSession);
          else if (result) redirect(response, checkoutPath + "?result=" + result);
          else redirect(response, standaloneCheckout ? checkoutPath : "/course");
        }

        if (method === "GET" && !action) {
          showCheckout(response, checkoutPath, order, requestUrl.searchParams.get("result"), checkoutSession);
          return;
        }
        if (method === "POST" && action === "pay") {
          const fields = demoFields ?? await readForm(request);
          const channel = fields.get("channel") ?? "card";
          const result = fields.get("result") ?? "success";
          if (fields.getAll("channel").length > 1 || fields.getAll("result").length > 1 ||
              !["card", "sbp"].includes(channel) || !["success", "declined", "canceled"].includes(result)) {
            throw new AppError(400, "Неизвестный сценарий тестовой оплаты.");
          }
          if (order.status === "pending" && result !== "success") {
            afterCheckoutPost(result);
            return;
          }
          if (result === "success") await simulatePayment(order, channel);
          afterCheckoutPost();
          return;
        }
      }
      if (pathname === "/family") {
        const owner = requireAccount("adult");
        if (method === "POST") {
          const invite = store.createInvite(owner);
          page(response, "Приглашение ребёнка", "<p>Откройте эту ссылку в другом браузере либо выберите детский профиль в приватном окне.</p>" +
            "<p>" + link("/invite/" + invite, "Открыть приглашение") + "</p><p>" + link("/family", "К подтверждению") + "</p>");
          return;
        }
        if (method === "GET") {
          const { child, requests, hasInvite } = store.family(owner);
          const prompts = requests.map((candidate) => "<li><p>" + escape(accounts.get(candidate.account_id)?.name || "Детский профиль") + " ждёт подтверждения.</p>" +
            form("/family/confirm", "Подтвердить", hidden("request", candidate.id) +
              '<label>Код, который видит ребёнок <input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required></label>') + "</li>").join("");
          page(response, "Семейный доступ", "<p>" + (child
            ? "Привязан профиль «" + escape(accounts.get(child.account_id)?.name || "Ребёнок") + "»."
            : "Детское место свободно.") + "</p>" +
            (child ? "<p>Аккаунт ребёнка закреплён за этим заказом.</p>" : form("/family", "Создать приглашение ребёнку")) +
            (hasInvite ? form("/family/revoke", "Отозвать приглашение") : "") +
            (prompts ? "<ul>" + prompts + "</ul>" : ""));
          return;
        }
      }
      if (method === "POST" && pathname === "/family/confirm") {
        const owner = requireAccount("adult");
        const values = await readForm(request);
        store.confirmInvite(owner, values.get("request"), values.get("code"));
        redirect(response, "/family");
        return;
      }
      if (method === "POST" && pathname === "/family/revoke") {
        store.revokeInvite(requireAccount("adult"));
        redirect(response, "/family");
        return;
      }
      const invite = /^\/invite\/([A-Za-z0-9_-]{32})$/.exec(pathname);
      if (invite && method === "GET") {
        const instructions = profile?.role === "child"
          ? form(pathname, "Запросить доступ")
          : "<p>Выберите детский тестовый профиль.</p>" + demoSignIn(pathname);
        page(response, "Приглашение к курсу", instructions);
        return;
      }
      if (invite && method === "POST") {
        requireAccount();
        if (profile.role !== "child") throw new AppError(403, "Приглашение открывается детским профилем.");
        const code = store.requestInvite(account, invite[1]);
        page(response, "Подтверждение доступа", "<p>Код сверки для родителя: <strong>" + escape(code) + "</strong></p>" +
          "<p>После подтверждения откройте «Мой курс».</p>");
        return;
      }
      const lesson = /^\/lessons\/([\w-]+)(?:\/(complete|video))?$/.exec(pathname);
      if (lesson) {
        requireAccount();
        const [, id, action] = lesson;
        if (method === "GET" && !action) {
          const { lesson: current, course } = store.visit(account, id);
          const next = course.chapters[course.chapters.findIndex((chapter) => chapter.id === id) + 1];
          const body = '<p>' + escape(current.summary) + '</p><video controls preload="metadata" src="' +
            pathname + '/video"></video>' +
            (current.completed ? "<p>Урок отмечен пройденным.</p>" : form(pathname + "/complete", "Отметить пройденным")) +
            (next?.available ? "<p>" + link("/lessons/" + next.id, "Следующий урок") + "</p>" : "") +
            "<p>" + link("/course", "К оглавлению") + "</p>";
          page(response, current.title, body);
          return;
        }
        if (method === "POST" && action === "complete") {
          store.complete(account, id);
          redirect(response, "/course");
          return;
        }
        if ((method === "GET" || method === "HEAD") && action === "video") {
          store.lessonFor(account, id);
          media(request, response, paidVideo);
          return;
        }
      }
      throw new AppError(404, "Страница не найдена.");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof AppError ? error.status : 500;
      if (status === 500) console.error("Ошибка локального приложения:", error.code || error.name);
      page(response, String(status), "<p>" + escape(status === 500 ? "Попробуйте ещё раз." : error.message) + "</p>", status);
    }
  });
  server.once("close", () => {
    identities?.close();
    store.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.APP_MODE !== "demo") throw new Error("Локальная сборка требует APP_MODE=demo.");
  const order = process.env.COURSE_ORDER || "all";
  if (!["all", "sequential"].includes(order)) throw new Error("COURSE_ORDER: all или sequential.");
  const key = process.env.IDENTITY_SHARED_KEY;
  const mailbox = process.env.IDENTITY_MAIL_URL;
  if (key && (!/^[a-f0-9]{64}$/.test(key) || !mailbox)) {
    throw new Error("Настройте локальный секрет веб-профиля и Mailpit.");
  }
  const identity = key ? { key, deliver: mailpitDelivery(mailbox) } : undefined;
  const server = createApp({ dbPath: process.env.COURSE_DB, sequential: order === "sequential", identity });
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 8080);
  server.listen(port, host, () => console.log("Локальный деморежим. Порт " + server.address().port + "."));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
}
