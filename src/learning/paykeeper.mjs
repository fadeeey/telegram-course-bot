import { randomUUID } from 'node:crypto';
import { acceptPaykeeperNotice, paymentAmount, demoGateway } from '../paykeeper.mjs';
import { AppError } from '../store.mjs';
import { migrate } from './ui.mjs';

const idPattern = /^\d{1,40}$/;
const captured = new Set(['obtained', 'success', 'stuck', 'partially_refunded']);
const single = value => Array.isArray(value) ? value.length === 1 ? value[0] : undefined : value;
const matches = (value, invoice) => value?.orderid === invoice.ref && value.clientid === invoice.client &&
  paymentAmount(value.pay_amount) === invoice.amount && (!value.currency || value.currency === invoice.currency);

export function learningPaykeeper(store, { mode, client, secret, terminal, method = 'sbp' }, { onPurchase = () => {} } = {}) {
  if (!['sandbox', 'demo-preview', 'public-demo'].includes(mode) || !client) throw new Error('Требуется явная конфигурация тестового PayKeeper.');
  const demo = mode === 'demo-preview' || mode === 'public-demo';
  if (mode === 'public-demo' && method !== 'card') throw new Error('Проверьте настройки предпросмотра PayKeeper.');
  const gateway = demo ? demoGateway(method) : undefined;
  const origin = new URL(terminal);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      (demo ? origin.origin !== 'https://demo.paykeeper.ru' : ['demo.paykeeper.ru', 'testgw.paykeeper.ru'].includes(origin.hostname))) throw new Error('Нужен выделенный тестовый терминал.');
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
  const invoiceFor = orderId => store.one('SELECT * FROM learning_provider_invoices WHERE order_id=?', orderId);
  const check = (invoice, paymentId, outcome, status = null, refund = null) => store.run(
    'INSERT INTO learning_provider_checks VALUES(?,?,?,?,?,?,?)', randomUUID(), invoice.ref, paymentId ?? null, outcome, status, refund, store.now());
  const safeLink = value => {
    try { const url = new URL(value); if (url.origin === origin.origin && !url.username && !url.password && !url.hash && (/^\/bill\/\d{1,40}$/.test(url.pathname) && (demo ? url.search === '?pstype=' + gateway : !url.search || (method && url.search === '?pstype=' + encodeURIComponent(method))))) return url.href; } catch {}
    throw new AppError(502, 'Некорректная ссылка тестового счёта.');
  };
  const saveInvoice = (invoice, id, url) => store.tx(() => {
    if (!idPattern.test(id ?? '')) throw new AppError(502, 'Некорректный номер счёта.');
    const current = invoiceFor(invoice.order_id);
    if (current.invoice && current.invoice !== id) throw new AppError(409, 'Конфликт счёта.');
    const validated = safeLink(url);
    if (new URL(validated).pathname !== '/bill/' + id) throw new AppError(502, 'Номер счёта не совпадает со ссылкой.');
    store.run('UPDATE learning_provider_invoices SET invoice=?,url=? WHERE ref=?', id, validated, invoice.ref);
    return invoiceFor(invoice.order_id);
  });
  async function issue(owner, orderId, role) {
    let { invoice, created } = store.tx(() => {
      const order = store.one('SELECT * FROM orders WHERE id=? AND buyer_id=?', orderId, owner);
      if (!order || order.status !== 'pending' || order.expires_at <= store.now() || order.buyer_role !== role) throw new AppError(409, 'Счёт уже закрыт или роль изменилась.');
      let invoice = invoiceFor(orderId);
      if (invoice) return { invoice, created: false };
      const ref = randomUUID();
      store.run('INSERT INTO learning_provider_invoices(ref,order_id,owner_id,amount,currency,buyer_role,client,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
        ref, orderId, owner, order.amount, 'RUB', role, randomUUID(), store.now(), Math.min(order.expires_at, store.now() + 30 * 60_000));
      return { invoice: invoiceFor(orderId), created: true };
    });
    if (created) {
      try { const result = await client.createInvoice(invoice); invoice = saveInvoice(invoice, result.id, result.url); }
      catch (error) { if (!(error instanceof AppError)) throw error; }
    } else if (!invoice.invoice) {
      const found = await client.findInvoices(invoice, store.now());
      const candidates = Array.isArray(found) ? found.filter(item => matches(item, invoice) && idPattern.test(item.id ?? '')) : [];
      if (candidates.length === 1) invoice = saveInvoice(invoice, candidates[0].id, client.linkFor(candidates[0].id));
    }
    const current = store.one('SELECT * FROM orders WHERE id=?', orderId);
    return invoice.invoice && invoice.expires_at > store.now() && current?.status === 'pending' && current.buyer_role === invoice.buyer_role
      ? { url: safeLink(invoice.url) } : {};
  }
  async function verify(invoice, paymentId) {
    if (!idPattern.test(paymentId ?? '')) throw new AppError(409, 'Нет номера операции.');
    const payment = single(await client.payment(paymentId));
    const refund = paymentAmount(payment?.refund_amount);
    if (!matches(payment, invoice) || payment?.id !== paymentId || refund === undefined) {
      store.tx(() => check(invoice, paymentId, 'provider_mismatch', payment?.status ?? null, refund ?? null));
      throw new AppError(409, 'Платёж не совпадает со счётом.');
    }
    return store.tx(() => {
      const current = invoiceFor(invoice.order_id);
      const order = store.one('SELECT * FROM orders WHERE id=?', invoice.order_id);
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
          (order.status !== 'paid' && (order.status !== 'pending' || order.expires_at <= store.now() || invoice.expires_at <= store.now()))) {
        check(invoice, paymentId, 'order_inactive_or_changed', payment.status, refund); return false;
      }
      let member;
      try {
        member = store.pay(invoice.owner_id, invoice.order_id, { paymentId: 'paykeeper:' + paymentId, expectedRole: invoice.buyer_role });
      } catch (error) {
        if (!error.code || String(error.code).startsWith('SQLITE')) throw error;
        check(invoice, paymentId, 'domain_conflict:' + error.code, payment.status, refund); return false;
      }
      onPurchase(invoice.owner_id, member);
      store.run('UPDATE learning_provider_invoices SET payment_id=? WHERE ref=?', paymentId, invoice.ref);
      check(invoice, paymentId, 'paid', payment.status, refund);
      return true;
    });
  }
  async function refresh(owner, orderId) {
    const invoice = invoiceFor(orderId);
    if (!invoice || invoice.owner_id !== owner || !invoice.invoice) return;
    const snapshot = single(await client.invoice(invoice.invoice));
    if (!matches(snapshot, invoice) || snapshot?.id !== invoice.invoice) { store.tx(() => check(invoice, null, 'invoice_mismatch')); return; }
    if (idPattern.test(snapshot.paymentid ?? '')) await verify(invoice, snapshot.paymentid);
    else if (invoice.payment_id) await verify(invoice, invoice.payment_id);
  }
  return {
    issue, refresh,
    async reconcile() {
      for (let i = 0; i < 3; i++) {
        const invoice = store.tx(() => {
          const now = store.now();
          const row = store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
            WHERE i.invoice IS NOT NULL AND i.payment_id IS NULL AND i.next_check_at<=? AND i.expires_at>?
              AND o.status='pending' AND o.expires_at>? AND o.buyer_id=i.owner_id AND o.amount=i.amount AND o.buyer_role=i.buyer_role
            ORDER BY i.next_check_at, i.created_at LIMIT 1`, now, now, now);
          if (row) store.run('UPDATE learning_provider_invoices SET next_check_at=? WHERE ref=?', now + 60_000, row.ref);
          return row;
        });
        if (!invoice) break;
        try { await refresh(invoice.owner_id, invoice.order_id); } catch { /* Retry after cooldown; continue other invoices. */ }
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
