import { createHash, timingSafeEqual } from "node:crypto";
import { AppError } from "./store.mjs";

const md5 = (value) => createHash("md5").update(value, "utf8").digest("hex");
const identifier = /^[A-Za-z0-9_-]{1,96}$/;

export function paymentAmount(value) {
  const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

// A wall-clock value is accepted only when it maps to exactly one merchant-zone instant.
export function providerInstant(value, timeZone = "Europe/Moscow") {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return;
  const naive = Date.parse(value.replace(" ", "T") + "Z");
  if (!Number.isFinite(naive) || new Date(naive).toISOString().slice(0, 19).replace("T", " ") !== value) return;
  const format = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const offsets = new Set([-86400000, 0, 86400000].map(delta => {
    const epoch = naive + delta;
    return Date.parse(format.format(epoch).replace(" ", "T") + "Z") - epoch;
  }));
  const candidates = [...offsets].map(offset => naive - offset).filter(epoch => format.format(epoch) === value);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function paykeeperClient(options, fetcher = fetch) { return createClient(options, fetcher, false); }
export function paykeeperLearningSandboxClient(options, fetcher = fetch) { return createClient(options, fetcher, false, false, true); }
export function paykeeperLearningLiveTestClient(options, fetcher = fetch) { return createClient(options, fetcher, false, false, true); }
export function paykeeperLearningLiveClient(options, fetcher = fetch) { return createClient(options, fetcher, false, false, true); }
export function demoGateway(method = "sbp") {
  if (method === "sbp") return "sbp_testgw";
  if (method === "card") return "testgw";
  throw new Error("Проверьте настройки предпросмотра PayKeeper.");
}
export function paykeeperDemoClient(botUsername, fetcher = fetch, method = "sbp") {
  return createClient({ terminal: "https://demo.paykeeper.ru", login: "demo", password: "demo", botUsername }, fetcher, demoGateway(method));
}
export function paykeeperPublicDemoClient(botUsername, fetcher = fetch) {
  return createClient({ terminal: "https://demo.paykeeper.ru", login: "demo", password: "demo", botUsername }, fetcher, demoGateway("card"), true);
}
function createClient({ terminal, login, password, timeZone = "Europe/Moscow", botUsername, pstype, fiscalProfile }, fetcher, demo, publicDemo = false, learningSandbox = false) {
  const base = new URL(terminal);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
      (!demo && ["demo.paykeeper.ru", "testgw.paykeeper.ru"].includes(base.hostname)) || !login || !password) {
    throw new Error("Укажите выделенный терминал и API-доступ PayKeeper.");
  }
  if (fiscalProfile !== undefined && (!learningSandbox || fiscalProfile !== "service_full_no_vat")) throw new Error("Проверьте фискальный профиль PayKeeper.");
  if (learningSandbox && pstype && !/^[A-Za-z0-9_-]{1,64}$/.test(pstype)) throw new Error("Проверьте метод оплаты PayKeeper.");
  const authorization = "Basic " + Buffer.from(login + ":" + password).toString("base64");
  const formatDate = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
  const formatDateTime = new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });

  async function request(path, { params, fields } = {}) {
    const url = new URL(path, base);
    if (params) url.search = new URLSearchParams(params);
    try {
      const response = await fetcher(url, {
        method: fields ? "POST" : "GET", body: fields ? new URLSearchParams(fields) : undefined,
        headers: { authorization, accept: "application/json" }, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error();
      const value = await response.json();
      if (value && !Array.isArray(value) && value.result === "fail") throw new Error();
      return value;
    } catch {
      throw new AppError(503, "PayKeeper временно не подтвердил запрос.");
    }
  }

  function invoiceLink(value) {
    try {
      const url = new URL(value);
      if (url.origin === base.origin && !url.username && !url.password && ((demo || learningSandbox) ? /^\/bill\/\d{1,40}$/.test(url.pathname) && !url.search && !url.hash : url.pathname.startsWith("/bill/"))) {
        if (demo || (learningSandbox && pstype)) url.searchParams.set("pstype", demo || pstype);
        return url.href;
      }
    } catch { }
    throw new AppError(502, "PayKeeper вернул неожиданный адрес счёта.");
  }

  return {
    timelyPayment(payment, invoice, snapshot) {
      const issued = providerInstant(snapshot?.created_datetime, timeZone);
      const expiry = providerInstant(snapshot?.expiry_datetime, timeZone);
      const at = providerInstant(payment?.obtain_datetime, timeZone);
      return issued !== undefined && expiry !== undefined && at !== undefined &&
        issued >= Math.floor(invoice.created_at / 1000) * 1000 && issued < expiry &&
        expiry === Math.floor(invoice.expires_at / 1000) * 1000 && at >= issued && at < expiry;
    },
    async createInvoice(invoice) {
      let token;
      try {
        ({ token } = await request("/info/settings/token/") ?? {});
        if (typeof token !== "string" || !token) throw new AppError(502, "PayKeeper не выдал токен счёта.");
      } catch (error) { error.createNotSent = true; throw error; }
      const service = fiscalProfile ? `;PKC|${JSON.stringify([{ name: "Психология в горных лыжах", price: invoice.amount / 100, quantity: 1, sum: invoice.amount / 100, tax: "none", item_type: "service", payment_type: "full" }])}|` : learningSandbox ? "Психология в горных лыжах" : JSON.stringify({ service_name: demo && !publicDemo ? "Тестовая услуга" : "Психология в горных лыжах",
        ...(!publicDemo && { user_result_callback: "https://t.me/" + botUsername + "?start=payment" }) });
      if (invoice.email !== undefined && (typeof invoice.email !== "string" || invoice.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(invoice.email))) throw Object.assign(new AppError(400, "Некорректный адрес чека."), { createNotSent: true });
      if (invoice.phone !== undefined && (typeof invoice.phone !== "string" || !/^\+?[0-9]{10,15}$/.test(invoice.phone))) throw Object.assign(new AppError(400, "Некорректный телефон чека."), { createNotSent: true });
      const result = await request("/change/invoice/preview/", { fields: {
        token, pay_amount: (invoice.amount / 100).toFixed(2), clientid: invoice.client, orderid: invoice.ref,
        ...(invoice.email && { client_email: invoice.email }), ...(invoice.phone && { client_phone: invoice.phone }),
        service_name: service, expiry: formatDateTime.format(invoice.expires_at),
      } });
      if (!result || typeof result.invoice_id !== "string" || !/^\d{1,40}$/.test(result.invoice_id)) {
        throw new AppError(502, "PayKeeper не вернул номер счёта.");
      }
      return { id: result.invoice_id, url: invoiceLink(result.invoice_url ?? new URL("/bill/" + result.invoice_id, base).href) };
    },
    findInvoices(invoice, now) {
      return request("/info/invoice/search/", { params: {
        query: invoice.ref, start_date: formatDate.format(invoice.created_at), end_date: formatDate.format(now + 86_400_000),
      } });
    },
    findPayments(invoice, now) {
      return request("/info/payments/search/", { params: {
        query: invoice.ref, beg_date: formatDate.format(invoice.created_at), end_date: formatDate.format(now + 86_400_000),
      } });
    },
    async receipt({ paymentId, amount, createdAt, now }) {
      if (!/^\d{1,40}$/.test(paymentId ?? '') || !Number.isSafeInteger(amount) || !Number.isFinite(createdAt) || !Number.isFinite(now)) return;
      const valid = row => row && String(row.payment_id) === paymentId && row.type === 'sale' && row.status === 'success' && paymentAmount(row.sum_cashless) === amount && /^\d{1,40}$/.test(String(row.id ?? ''));
      const list = await request("/info/receipts/bydate/", { params: { start: formatDate.format(createdAt), end: formatDate.format(now + 86_400_000), 'receipt_type[0]': 'sale', 'sum_type[0]': 'sum_cashless', 'status[0]': 'success', limit: '100' } });
      const candidates = Array.isArray(list?.receipts) ? list.receipts.filter(valid) : [];
      if (candidates.length !== 1) return;
      const id = String(candidates[0].id), detail = await request("/info/receipts/byid/", { params: { id } });
      if (!valid(detail) || String(detail.id) !== id || !/^[A-Za-z0-9_-]{1,128}$/.test(detail.fop_receipt_key || '')) return;
      return new URL(`/receipt/${detail.fop_receipt_key}/?rc_id=${id}`, base).href;
    },
    invoice(id) { return request("/info/invoice/byid/", { params: { id } }); },
    payment(id) { return request("/info/payments/byid/", { params: { id } }); },
    linkFor(id) { return invoiceLink(new URL("/bill/" + id, base).href); },
  };
}

function noticeField(form, name, required = true) {
  const values = form.getAll(name);
  if (values.length > 1 || (required && !values[0])) {
    throw new AppError(400, "Некорректные поля платёжного уведомления.");
  }
  return values[0] ?? "";
}

export async function acceptPaykeeperNotice(form, { secret, currency, findAttempt, applyPayment }) {
  if (!secret || !currency) throw new Error("Платёжный терминал не настроен.");
  const paymentId = noticeField(form, "id");
  const externalOrder = noticeField(form, "orderid");
  const client = noticeField(form, "clientid");
  const invoice = noticeField(form, "invoice_id", false);
  const batchDate = noticeField(form, "batch_date", false);
  const key = noticeField(form, "key");
  const amount = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(noticeField(form, "sum"));
  if (!identifier.test(paymentId) || !identifier.test(externalOrder) || !identifier.test(client) ||
      (invoice && !identifier.test(invoice)) || !amount || !/^[0-9a-f]{32}$/i.test(key)) {
    throw new AppError(400, "Некорректный формат платёжного уведомления.");
  }
  const rubles = Number(amount[1]);
  const fraction = (amount[2] ?? "").padEnd(2, "0");
  const sum = rubles * 100 + Number(fraction);
  const expected = md5(paymentId + rubles + "." + fraction + client + externalOrder + secret);
  if (!timingSafeEqual(Buffer.from(key, "hex"), Buffer.from(expected, "hex"))) {
    throw new AppError(403, "Подпись платёжного уведомления не совпала.");
  }
  const attempt = await findAttempt(externalOrder);
  if (!attempt || sum <= 0 || attempt.amount !== sum || attempt.client !== client || attempt.currency !== currency ||
      (invoice && attempt.invoice !== invoice)) {
    throw new AppError(409, "Платёж не совпадает с ожидаемой попыткой.");
  }
  if (batchDate) throw new AppError(409, "Нужно подтвердить списание по платёжному терминалу.");
  await applyPayment({ paymentId, attemptId: attempt.id, amount: sum, currency });
  return "OK " + md5(paymentId + secret);
}
