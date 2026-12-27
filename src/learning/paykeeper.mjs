import { randomUUID } from 'node:crypto';
import { acceptPaykeeperNotice, paymentAmount, demoGateway } from '../paykeeper.mjs';
import { AppError } from '../store.mjs';
import { migrate } from './ui.mjs';

const idPattern = /^\d{1,40}$/;
const captured = new Set(['obtained', 'success', 'stuck', 'partially_refunded']);
function logSlowOperation({ operation, durationMs, ok }) {
  if (durationMs >= 1000) console.warn(JSON.stringify({ event: "learning_payment_latency", operation, durationMs, ok }));
}
const single = value => Array.isArray(value) ? value.length === 1 ? value[0] : undefined : value;
const matches = (value, invoice) => value?.orderid === invoice.ref && value.clientid === invoice.client &&
  paymentAmount(value.pay_amount) === invoice.amount && (!value.currency || value.currency === invoice.currency);

export function learningPaykeeper(store, { mode, client, secret, terminal, method = 'sbp', fiscalProfile, allowedOwner, additionalAllowedOwner, onTiming = logSlowOperation }, { onPurchase = () => {}, onInvoice = () => {}, onReceipt = () => {}, canIssue } = {}) {
  if (!['sandbox', 'demo-preview', 'public-demo', 'paykeeper-live-test', 'paykeeper-live'].includes(mode) || !client) throw new Error('Требуется явная конфигурация PayKeeper.');
  if (fiscalProfile !== undefined && (!['sandbox', 'paykeeper-live-test', 'paykeeper-live'].includes(mode) || fiscalProfile !== 'service_full_no_vat')) throw new Error('Проверьте фискальный профиль PayKeeper.');
  const liveTest = mode === 'paykeeper-live-test';
  const validId = id => Number.isSafeInteger(id) && id > 0;
  if (additionalAllowedOwner !== undefined && (!liveTest || !validId(additionalAllowedOwner) || additionalAllowedOwner === allowedOwner)) throw new Error('Проверьте ограничения реальной оплаты.');
  if (liveTest && (!validId(allowedOwner) || fiscalProfile !== 'service_full_no_vat' || secret || method)) throw new Error('Проверьте ограничения реальной оплаты.');
  if (mode === 'paykeeper-live' && (allowedOwner !== undefined || fiscalProfile !== 'service_full_no_vat' || secret || method)) throw new Error('Проверьте настройки реальной оплаты.');
  const owners = additionalAllowedOwner === undefined ? [allowedOwner] : [allowedOwner, additionalAllowedOwner];
  const eligible = invoice => !liveTest || (owners.includes(invoice?.owner_id) && invoice.amount === 10000 && invoice.currency === 'RUB');
  const ownerFilter = liveTest ? "AND i.amount=10000 AND i.currency='RUB' AND i.owner_id IN (SELECT value FROM json_each(?))" : '';
  const ownerParams = liveTest ? [JSON.stringify(owners)] : [];
  const demo = mode === 'demo-preview' || mode === 'public-demo';
  if (mode === 'public-demo' && method !== 'card') throw new Error('Проверьте настройки предпросмотра PayKeeper.');
  const gateway = demo ? demoGateway(method) : undefined;
  const origin = new URL(terminal);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      (demo ? origin.origin !== 'https://demo.paykeeper.ru' : ['demo.paykeeper.ru', 'testgw.paykeeper.ru'].includes(origin.hostname))) throw new Error('Нужен выделенный терминал PayKeeper.');
  migrate(store, 'paykeeper-1', `
    CREATE TABLE learning_provider_invoices(ref TEXT PRIMARY KEY, order_id TEXT UNIQUE NOT NULL REFERENCES orders(id), owner_id INTEGER NOT NULL,
      amount INTEGER NOT NULL, currency TEXT NOT NULL, buyer_role TEXT NOT NULL, client TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, invoice TEXT UNIQUE, url TEXT, payment_id TEXT UNIQUE) STRICT;
    CREATE TABLE learning_provider_checks(id TEXT PRIMARY KEY, ref TEXT NOT NULL, payment_id TEXT, outcome TEXT NOT NULL,
      provider_status TEXT, refund_amount INTEGER, created_at INTEGER NOT NULL) STRICT;
  `);
  migrate(store, 'paykeeper-poll-1', `
    ALTER TABLE learning_provider_invoices ADD COLUMN next_check_at INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX learning_provider_invoices_poll ON learning_provider_invoices(next_check_at) WHERE invoice IS NOT NULL AND payment_id IS NULL;
  `);
  migrate(store, 'paykeeper-queue-1', `
    ALTER TABLE learning_provider_invoices ADD COLUMN issue_attempted INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE learning_provider_invoices ADD COLUMN issue_due_at INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE learning_provider_invoices ADD COLUMN issue_error INTEGER NOT NULL DEFAULT 0;
  `);
  migrate(store, 'paykeeper-paid-reconcile-1', `ALTER TABLE learning_provider_invoices ADD COLUMN next_paid_check_at INTEGER NOT NULL DEFAULT 0; CREATE INDEX learning_provider_paid_check ON learning_provider_invoices(next_paid_check_at) WHERE payment_id IS NOT NULL;`);
  migrate(store, 'paykeeper-contact-1', `CREATE TABLE learning_provider_contacts(ref TEXT PRIMARY KEY REFERENCES learning_provider_invoices(ref) ON DELETE CASCADE, kind TEXT NOT NULL, value TEXT NOT NULL) STRICT;`);
  migrate(store, 'paykeeper-receipt-1', `ALTER TABLE learning_provider_invoices ADD COLUMN receipt_url TEXT; ALTER TABLE learning_provider_invoices ADD COLUMN receipt_next_at INTEGER NOT NULL DEFAULT 0; ALTER TABLE learning_provider_invoices ADD COLUMN receipt_attempts INTEGER NOT NULL DEFAULT 0;`);
  migrate(store, 'paykeeper-resolution-1', `
    ALTER TABLE learning_provider_invoices ADD COLUMN resolution TEXT NOT NULL DEFAULT 'unresolved' CHECK(resolution IN ('unresolved','closed_unpaid','review'));
    ALTER TABLE learning_provider_invoices ADD COLUMN resolution_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE learning_provider_invoices ADD COLUMN resolution_started_at INTEGER;
  `);
  // Only fixed operation names and durations leave this module, including on failure.
  function timed(operation, work) {
    const start = performance.now();
    const record = ok => {
      try { onTiming({ operation, durationMs: Math.round(performance.now() - start), ok }); }
      catch { /* Diagnostics cannot change the payment outcome. */ }
    };
    try {
      const result = work();
      if (result?.then) return result.then(value => { record(true); return value; }, error => { record(false); throw error; });
      record(true);
      return result;
    } catch (error) { record(false); throw error; }
  }
  const provider = (operation, ...args) => timed("provider." + operation, () => client[operation](...args));
  const invoiceFor = orderId => store.one('SELECT * FROM learning_provider_invoices WHERE order_id=?', orderId);
  const check = (invoice, paymentId, outcome, status = null, refund = null) => store.run(
    'INSERT INTO learning_provider_checks VALUES(?,?,?,?,?,?,?)', randomUUID(), invoice.ref, paymentId ?? null, outcome, status, refund, store.now());
  const safeLink = value => {
    try { const url = new URL(value); if (url.origin === origin.origin && !url.username && !url.password && !url.hash && (/^\/bill\/\d{1,40}$/.test(url.pathname) && (demo ? url.search === '?pstype=' + gateway : !url.search || (method && url.search === '?pstype=' + encodeURIComponent(method))))) return url.href; } catch {}
    throw new AppError(502, 'Некорректная ссылка счёта.');
  };
  const saveInvoice = (invoice, id, url) => timed("sqlite.saveInvoice", () => store.tx(() => {
    if (!idPattern.test(id ?? '')) throw new AppError(502, 'Некорректный номер счёта.');
    const current = invoiceFor(invoice.order_id);
    if (current.invoice && current.invoice !== id) throw new AppError(409, 'Конфликт счёта.');
    const validated = safeLink(url);
    if (new URL(validated).pathname !== '/bill/' + id) throw new AppError(502, 'Номер счёта не совпадает со ссылкой.');
    store.run('UPDATE learning_provider_invoices SET invoice=?,url=?,issue_error=0 WHERE ref=?', id, validated, invoice.ref);
    onInvoice(invoice.owner_id, invoice.order_id);
    return invoiceFor(invoice.order_id);
  }));
  function reserve(owner, orderId, role, contact) {
    return store.tx(() => {
      const order = store.one('SELECT * FROM orders WHERE id=? AND buyer_id=?', orderId, owner);
      if ((liveTest && (!owners.includes(owner) || order?.amount !== 10000)) || !order || order.amount <= 0 || order.status !== 'pending' || order.expires_at <= store.now() || order.buyer_role !== role) throw new AppError(409, 'Счёт уже закрыт или роль изменилась.');
      let invoice = invoiceFor(orderId);
      if (!invoice?.invoice && canIssue && !canIssue(owner)) throw new AppError(409, 'Подтвердите условия участия.');
      if (!invoice) {
        const ref = 'KURS-' + randomUUID();
        store.run('INSERT INTO learning_provider_invoices(ref,order_id,owner_id,amount,currency,buyer_role,client,created_at,expires_at,issue_attempted,issue_due_at) VALUES(?,?,?,?,?,?,?,?,?,0,?)',
          ref, orderId, owner, order.amount, 'RUB', role, randomUUID(), store.now(), Math.min(order.expires_at, store.now() + 30 * 60_000), store.now());
        invoice = invoiceFor(orderId);
        if (contact) store.run('INSERT INTO learning_provider_contacts VALUES(?,?,?)', ref, contact.kind, contact.value);
      }
      if (!invoice.invoice && !invoice.issue_attempted && invoice.issue_due_at > store.now()) {
        store.run('UPDATE learning_provider_invoices SET issue_due_at=? WHERE ref=?', store.now(), invoice.ref);
      }
      if (invoice.invoice && invoice.next_check_at <= store.now()) store.run('UPDATE learning_provider_invoices SET next_check_at=? WHERE ref=?', store.now(), invoice.ref);
      return invoice;
    });
  }
  async function issue(owner, orderId, role) {
    const invoice = reserve(owner, orderId, role);
    if (!invoice.invoice) await processIssue(invoice.ref);
    const current = invoiceFor(orderId);
    return current.invoice && current.expires_at > store.now() ? { url: safeLink(current.url) } : {};
  }
  async function processIssue(ref) {
    const claim = store.tx(() => {
      const now = store.now();
      const invoice = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
        WHERE i.ref=? AND i.invoice IS NULL AND i.issue_due_at<=? AND i.expires_at>? AND o.status='pending'
        AND o.expires_at>? AND o.buyer_id=i.owner_id AND o.amount=i.amount AND o.buyer_role=i.buyer_role`, ref, now, now, now);
      if (!invoice || !eligible(invoice)) return;
      // Only a queued invoice identifies its buyer in production. A stale offer
      // must not prevent other buyers from being served in this batch.
      if (!invoice.issue_attempted && canIssue && !canIssue(invoice.owner_id)) {
        store.run('UPDATE learning_provider_invoices SET issue_due_at=? WHERE ref=?', now + 60_000, ref);
        return;
      }
      store.run('UPDATE learning_provider_invoices SET issue_attempted=1,issue_due_at=? WHERE ref=?', now + 60_000, ref);
      return invoice;
    });
    if (!claim || !eligible(claim)) return;
    try {
      if (!claim.issue_attempted) {
        const contact = store.one('SELECT kind,value FROM learning_provider_contacts WHERE ref=?', claim.ref);
        const result = await provider("createInvoice", { ...claim, ...(contact && { [contact.kind]: contact.value }) });
        saveInvoice(claim, result.id, result.url);
        store.run('DELETE FROM learning_provider_contacts WHERE ref=?', ref);
      } else {
        store.run('DELETE FROM learning_provider_contacts WHERE ref=?', ref);
        const found = await provider("findInvoices", claim, store.now());
        const candidates = Array.isArray(found) ? found.filter(item => matches(item, claim) && idPattern.test(item.id ?? '')) : [];
        if (candidates.length === 1) saveInvoice(claim, candidates[0].id, client.linkFor(candidates[0].id));
        else store.run('UPDATE learning_provider_invoices SET issue_error=1 WHERE ref=?', ref);
      }
    } catch (error) { store.tx(() => { store.run('UPDATE learning_provider_invoices SET issue_error=1,issue_attempted=? WHERE ref=?', error.createNotSent === true ? 0 : 1, ref); if (error.createNotSent !== true) store.run('DELETE FROM learning_provider_contacts WHERE ref=?', ref); }); }
  }
  async function verify(invoice, paymentId, invoiceSnapshot) {
    if (!eligible(invoice)) throw new AppError(409, 'Платёж не соответствует ограничениям.');
    if (!idPattern.test(paymentId ?? '')) throw new AppError(409, 'Нет номера операции.');
    const payment = single(await provider("payment", paymentId));
    const refund = paymentAmount(payment?.refund_amount);
    // For delayed confirmation, independently bind the provider payment to the issued invoice.
    let lateEvidence = false;
    if (store.now() >= invoice.expires_at) {
      const snapshot = invoiceSnapshot ?? single(await provider("invoice", invoice.invoice));
      lateEvidence = matches(snapshot, invoice) && snapshot?.id === invoice.invoice &&
        snapshot.status === 'paid' && snapshot.paymentid === paymentId &&
        typeof client.timelyPayment === 'function' && client.timelyPayment(payment, invoice, snapshot) === true;
    }
    if (!matches(payment, invoice) || payment?.id !== paymentId || refund === undefined) {
      store.tx(() => check(invoice, paymentId, 'provider_mismatch', payment?.status ?? null, refund ?? null));
      throw new AppError(409, 'Платёж не совпадает со счётом.');
    }
    return timed("sqlite.verify", () => store.tx(() => {
      const current = invoiceFor(invoice.order_id);
      const order = store.one('SELECT * FROM orders WHERE id=?', invoice.order_id);
      if (['paykeeper-live-test', 'paykeeper-live'].includes(mode) && payment.status === 'refunded' && refund < invoice.amount) {
        check(invoice, paymentId, 'partial_refund_review', payment.status, refund); return false;
      }
      if (payment.status === 'refunded' || refund >= invoice.amount) {
        if (current.payment_id === paymentId && order?.status === 'paid') {
          store.transitionOrder(order, 'refunded');
          check(invoice, paymentId, 'refunded', payment.status, refund);
          store.event('provider_refund', order.buyer_id, { order_id: order.id, payment_id: paymentId, amount: refund }, 'provider-refund:' + paymentId);
          return true;
        }
        check(invoice, paymentId, 'refund_unmatched', payment.status, refund); return false;
      }
      if (!captured.has(payment.status)) { check(invoice, paymentId, 'unconfirmed', payment.status ?? null, refund); return false; }
      if (refund > 0) { check(invoice, paymentId, 'partial_refund_review', payment.status, refund); return false; }
      if (current.payment_id && current.payment_id !== paymentId) { check(invoice, paymentId, 'payment_conflict', payment.status, refund); return false; }
      if (store.one('SELECT ref FROM learning_provider_invoices WHERE payment_id=? AND ref<>?', paymentId, invoice.ref)) {
        check(invoice, paymentId, 'payment_conflict', payment.status, refund); return false;
      }
      if (!order || order.buyer_id !== invoice.owner_id || order.amount !== invoice.amount || order.buyer_role !== invoice.buyer_role ||
          (order.status !== 'paid' && !((order.status === 'pending' && order.expires_at > store.now() && invoice.expires_at > store.now()) || ((order.status === 'expired' || order.status === 'pending') && lateEvidence)))) {
        check(invoice, paymentId, 'order_inactive_or_changed', payment.status, refund); return false;
      }
      let member;
      try {
        member = store.pay(invoice.owner_id, invoice.order_id, { paymentId: 'paykeeper:' + paymentId, expectedRole: invoice.buyer_role, verifiedExpired: lateEvidence });
      } catch (error) {
        if (!error.code || String(error.code).startsWith('SQLITE')) throw error;
        check(invoice, paymentId, 'domain_conflict:' + error.code, payment.status, refund); return false;
      }
      onPurchase(invoice.owner_id, member, order.status !== 'paid');
      store.run('UPDATE learning_provider_invoices SET payment_id=? WHERE ref=?', paymentId, invoice.ref);
      check(invoice, paymentId, 'paid', payment.status, refund);
      return true;
    }));
  }
  async function refreshInvoice(owner, orderId) {
    const invoice = invoiceFor(orderId);
    if (!invoice || !eligible(invoice) || invoice.owner_id !== owner || !invoice.invoice) return;
    const snapshot = single(await provider("invoice", invoice.invoice));
    if (!matches(snapshot, invoice) || snapshot?.id !== invoice.invoice) { store.tx(() => check(invoice, null, 'invoice_mismatch')); return false; }
    if (snapshot.status === 'expired' && (snapshot.paymentid === null || snapshot.paymentid === '') &&
        (snapshot.paid_datetime == null || snapshot.paid_datetime === '' || snapshot.paid_datetime === 'null') && store.now() >= invoice.expires_at) {
      store.tx(() => {
        const current = invoiceFor(orderId);
        const order = store.one('SELECT * FROM orders WHERE id=?', orderId);
        if (!current || current.invoice !== snapshot.id || current.payment_id || current.resolution === 'closed_unpaid' ||
            !order || order.buyer_id !== current.owner_id || order.amount !== current.amount) return;
        if (order.status === 'pending') store.transitionOrder(order, 'expired');
        if (!['pending', 'expired', 'cancelled'].includes(order.status)) return;
        store.run("UPDATE learning_provider_invoices SET resolution='closed_unpaid' WHERE ref=? AND payment_id IS NULL", current.ref);
        check(current, null, 'closed_unpaid', snapshot.status);
      });
      return;
    }
    if (idPattern.test(snapshot.paymentid ?? '')) await verify(invoice, snapshot.paymentid, snapshot);
    else if (invoice.payment_id) await verify(invoice, invoice.payment_id);
  }
  const inFlight = new Map(), requested = new Map();
  function refresh(owner, orderId) {
    if (inFlight.has(orderId)) return inFlight.get(orderId);
    const task = refreshInvoice(owner, orderId).finally(() => inFlight.delete(orderId));
    inFlight.set(orderId, task);
    return task;
  }
  function requestCheck(owner, orderId, role) {
    const now = store.now();
    const invoice = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
      WHERE i.order_id=? AND i.owner_id=? AND i.buyer_role=? AND i.invoice IS NOT NULL AND i.payment_id IS NULL
        AND i.expires_at>? AND o.status='pending' AND o.expires_at>? AND o.buyer_id=i.owner_id
        AND o.buyer_role=i.buyer_role AND o.amount=i.amount AND i.currency='RUB'`, orderId, owner, role, now, now);
    if (!invoice || !eligible(invoice)) return;
    if (inFlight.has(orderId)) return inFlight.get(orderId);
    if (requested.has(orderId) && now-requested.get(orderId).at<15_000) return requested.get(orderId).task;
    for (const [key, { at }] of requested) if (now-at>=15_000) requested.delete(key);

    store.run('UPDATE learning_provider_invoices SET next_check_at=? WHERE ref=?', now + 15_000, invoice.ref);
    const task = refresh(owner, orderId);
    requested.set(orderId, { at: now, task });
    return task;
  }
  return {
    issue, refresh, reserve, requestCheck,
    async reconcile() {
      store.run("DELETE FROM learning_provider_contacts WHERE ref IN (SELECT i.ref FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id WHERE i.expires_at<=? OR o.status<>'pending')", store.now());
      for (let i = 0; i < 3; i++) {
        const item = store.one(`SELECT i.ref FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
          WHERE i.invoice IS NULL AND i.issue_due_at<=? AND i.expires_at>? AND o.status='pending' AND o.expires_at>?
          AND o.buyer_id=i.owner_id AND o.amount=i.amount AND o.buyer_role=i.buyer_role
          ${ownerFilter}
          ORDER BY i.issue_due_at, i.created_at LIMIT 1`,
          store.now(), store.now(), store.now(), ...ownerParams);
        if (!item) break;
        await processIssue(item.ref);
      }
      // Current customers should not wait behind historical lookups or receipt retries.
      for (let i = 0; i < 3; i++) {
        const invoice = store.tx(() => {
          const now = store.now();
          const row = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
            WHERE i.invoice IS NOT NULL AND i.payment_id IS NULL AND i.next_check_at<=? AND i.expires_at>?
              AND o.status='pending' AND o.expires_at>? AND o.buyer_id=i.owner_id AND o.amount=i.amount AND o.buyer_role=i.buyer_role
            ${ownerFilter}
            ORDER BY i.next_check_at, i.created_at LIMIT 1`, now, now, now, ...ownerParams);
          if (row) store.run('UPDATE learning_provider_invoices SET next_check_at=? WHERE ref=?', now + (now - row.created_at < 10 * 60_000 ? 15_000 : 60_000), row.ref);
          return row;
        });
        if (!invoice) break;
        try {
          await refresh(invoice.owner_id, invoice.order_id);
        } catch { continue; }
        // This pass just verified a captured payment. Do not query it again below.
        store.run('UPDATE learning_provider_invoices SET next_paid_check_at=? WHERE ref=? AND payment_id IS NOT NULL AND next_paid_check_at=0',
          store.now() + 5 * 60_000, invoice.ref);
      }
      // Resolve old issued invoices and ambiguous POSTs with bounded, durable retries.
      // An ambiguous POST is searched by the original ref; it is never sent again.
      for (let i = 0; i < 3; i++) {
        const item = store.tx(() => {
          const now = store.now();
          const row = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
            WHERE i.resolution='unresolved' AND i.payment_id IS NULL AND (i.invoice IS NOT NULL OR i.issue_attempted=1)
              AND (i.expires_at<=? OR o.status IN ('expired','cancelled')) AND o.status IN ('pending','expired','cancelled')
              AND i.next_check_at<=? AND o.buyer_id=i.owner_id AND o.amount=i.amount
              ${ownerFilter}
            ORDER BY i.next_check_at, i.created_at LIMIT 1`, now, now, ...ownerParams);
          if (!row) return;
          const attempts = row.resolution_attempts + 1;
          const started = row.resolution_started_at ?? now;
          const review = attempts >= 12 || now - started >= 24 * 60 * 60_000;
          const delay = Math.min(15, 2 ** Math.min(attempts - 1, 4)) * 60_000;
          store.run("UPDATE learning_provider_invoices SET resolution=?,resolution_attempts=?,resolution_started_at=?,next_check_at=? WHERE ref=? AND resolution='unresolved'", review ? 'review' : 'unresolved', attempts, started, now + delay, row.ref);
          return row;
        });
        if (!item) break;
        if (!eligible(item)) continue;
        try {
          if (!item.invoice) {
            const found = await provider("findInvoices", item, store.now());
            const candidates = Array.isArray(found) ? found.filter(value => matches(value, item) && idPattern.test(value.id ?? '')) : [];
            if (candidates.length !== 1) continue;
            saveInvoice(item, candidates[0].id, client.linkFor(candidates[0].id));
          }
          await refresh(item.owner_id, item.order_id);
        } catch { /* An unresolved case is retried or retained for operator review. */ }
      }
      if (fiscalProfile && typeof client.receipt === 'function') for (let i = 0; i < 3; i++) {
        const item = store.tx(() => {
          const row = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id WHERE i.payment_id IS NOT NULL AND i.receipt_url IS NULL AND i.receipt_next_at<=? AND o.status='paid' AND o.buyer_id=i.owner_id ${ownerFilter} ORDER BY i.receipt_next_at LIMIT 1`, store.now(), ...ownerParams);
          if (row) store.run('UPDATE learning_provider_invoices SET receipt_next_at=?,receipt_attempts=receipt_attempts+1 WHERE ref=?', store.now() + (row.receipt_attempts < 20 ? 60_000 : 15 * 60_000), row.ref);
          return row;
        });
        if (!item) break;
        if (!eligible(item)) continue;
        try {
          const value = await provider("receipt", { paymentId: item.payment_id, amount: item.amount, createdAt: item.created_at, now: store.now() });
          if (!value) continue;
          const link = new URL(value);
          if (link.origin !== origin.origin || link.username || link.password || link.hash || !/^\/receipt\/[A-Za-z0-9_-]{1,128}\/$/.test(link.pathname) || !/^\?rc_id=\d{1,40}$/.test(link.search)) continue;
          store.tx(() => {
            const order = store.one("SELECT status FROM orders WHERE id=? AND buyer_id=?", item.order_id, item.owner_id);
            if (order?.status !== 'paid') return;
            const result = store.run('UPDATE learning_provider_invoices SET receipt_url=? WHERE ref=? AND payment_id=? AND receipt_url IS NULL', link.href, item.ref, item.payment_id);
            if (result.changes) onReceipt(item.owner_id, item.order_id);
          });
        } catch { /* Missing/unverified receipt remains independent of access. */ }
      }
      for (let i = 0; i < 2; i++) {
        const invoice = store.tx(() => {
          const now = store.now();
          const row = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
            WHERE i.invoice IS NOT NULL AND i.payment_id IS NOT NULL AND i.next_paid_check_at<=? AND o.status='paid'
              AND o.buyer_id=i.owner_id AND o.amount=i.amount AND o.buyer_role=i.buyer_role
            ${ownerFilter}
            ORDER BY i.next_paid_check_at, i.created_at LIMIT 1`, now, ...ownerParams);
          if (row) store.run('UPDATE learning_provider_invoices SET next_paid_check_at=? WHERE ref=?', now + 5 * 60_000, row.ref);
          return row;
        });
        if (!invoice) break;
        try { await refresh(invoice.owner_id, invoice.order_id); } catch { /* Keep access until a confirmed refund. */ }
      }
    },
    async notify(form) {
      if (!secret) throw new AppError(403, 'Уведомления не настроены.');
      let invoice;
      try {
        return await acceptPaykeeperNotice(form, { secret, currency: 'RUB',
          findAttempt(ref) { invoice = store.one('SELECT * FROM learning_provider_invoices WHERE ref=?', ref); return invoice?.invoice ? { ...invoice, id: invoice.ref } : undefined; },
          async applyPayment({ paymentId }) { if (!await verify(invoice, paymentId)) throw new AppError(409, 'Платёж требует сверки.'); },
        });
      } catch (error) {
        // Record a mismatched notice only after independently validating the signature and field cardinality.
        if (invoice && error instanceof AppError && error.status === 409 &&
            (paymentAmount(form.get('sum')) !== invoice.amount || form.get('clientid') !== invoice.client ||
             (form.get('invoice_id') && form.get('invoice_id') !== invoice.invoice))) {
          try {
            await acceptPaykeeperNotice(form, { secret, currency: 'RUB',
              findAttempt: () => ({ id: invoice.ref, amount: paymentAmount(form.get('sum')), client: form.get('clientid'), currency: 'RUB', invoice: form.get('invoice_id') }),
              applyPayment: () => {},
            });
            store.tx(() => check(invoice, form.get('id'), 'notice_mismatch'));
          } catch { /* invalid or unverifiable notices do not enter the reconciliation ledger */ }
        }
        throw error;
      }
    },
  };
}
