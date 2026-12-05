import { acceptPaykeeperNotice, paymentAmount } from "./paykeeper.mjs";
import { AppError } from "./store.mjs";

const captureStates = new Set(["obtained", "success", "stuck", "partially_refunded"]);
const providerId = (value) => typeof value === "string" && /^\d{1,40}$/.test(value);
const record = (value) => Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;
const matches = (value, invoice) => value?.orderid === invoice.ref && value.clientid === invoice.client &&
  paymentAmount(value.pay_amount) === invoice.amount && (!value.currency || value.currency === invoice.currency);

export function sandboxPayments(store, client, secret, { now = Date.now } = {}) {
  const checking = new Map();

  async function verifyPayment(invoice, paymentId) {
    if (!providerId(paymentId)) throw new AppError(409, "Нет номера подтверждённой операции.");
    const payment = record(await client.payment(paymentId));
    if (!matches(payment, invoice) || payment.id !== paymentId) {
      throw new AppError(409, "Платёж PayKeeper не совпадает со счётом.");
    }
    const refunded = paymentAmount(payment.refund_amount);
    if (payment.status === "refunded" || refunded >= invoice.amount) {
      if (store.paymentToCheck(invoice.order_id)?.payment_id === paymentId) {
        if (store.orderFor(invoice.owner_id)?.status === "paid") store.refund(invoice.owner_id, invoice.order_id);
        return true;
      }
      return false;
    }
    if (!captureStates.has(payment.status) || refunded === undefined) return false;
    store.applyPayment({ paymentId, attemptId: invoice.attempt_id, amount: invoice.amount,
      currency: invoice.currency, providerRef: invoice.ref });
    return true;
  }

  async function inspect(invoice) {
    try {
      if (invoice.order_status === "paid") {
        const grant = store.paymentToCheck(invoice.order_id);
        if (grant?.invoice_ref === invoice.ref) await verifyPayment(invoice, grant.payment_id);
        return;
      }
      if (!invoice.invoice) {
        const found = await client.findInvoices(invoice, now());
        if (!Array.isArray(found)) return;
        const candidates = found.filter((item) => matches(item, invoice) && providerId(item.id));
        if (candidates.length !== 1) return;
        const item = candidates[0];
        invoice = store.saveInvoice(invoice.ref, item.id, client.linkFor(item.id));
      }
      const snapshot = record(await client.invoice(invoice.invoice));
      if (!matches(snapshot, invoice) || snapshot.id !== invoice.invoice) return;
      const paymentId = snapshot.paymentid;
      if (providerId(paymentId)) {
        await verifyPayment(invoice, paymentId);
        return;
      }
      if (snapshot.status === "expired" && (paymentId === null || paymentId === "")) {
        const payments = await client.findPayments(invoice, now());
        if (!Array.isArray(payments)) return;
        const related = payments.filter((payment) => payment?.orderid === invoice.ref);
        const captured = related.find((payment) => matches(payment, invoice) && captureStates.has(payment.status));
        if (captured) await verifyPayment(invoice, captured.id);
        else if (related.every((payment) => matches(payment, invoice) && ["failed", "canceled"].includes(payment.status))) {
          store.checkInvoice(invoice.ref, true);
        }
      }
    } finally {
      store.checkInvoice(invoice.ref);
    }
  }

  function reconcile(invoice) {
    if (!checking.has(invoice.ref)) {
      const operation = inspect(invoice).catch((error) => {
        if (!(error instanceof AppError)) throw error;
      }).finally(() => checking.delete(invoice.ref));
      checking.set(invoice.ref, operation);
    }
    return checking.get(invoice.ref);
  }

  function current(account) {
    const order = store.orderFor(account);
    if (!order || order.status !== "pending") return { order };
    const invoice = store.invoiceFor(order.id);
    return { order, state: invoice?.state,
      url: invoice?.state === "open" && invoice.expires_at > now() ? invoice.url : undefined };
  }

  return {
    current,
    async issue(account) {
      const order = store.checkout(account);
      if (order.status !== "pending") return current(account);
      const { invoice, created } = store.reserveInvoice(account, order.id, now() + 30 * 60_000);
      if (created) {
        try {
          const issued = await client.createInvoice(invoice);
          store.saveInvoice(invoice.ref, issued.id, issued.url);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          // A failed response may still have created an invoice. Reconcile this reference before issuing another.
        }
      }
      return current(account);
    },
    async refresh(account) {
      const order = store.orderFor(account);
      if (order?.status === "pending") {
        const invoice = store.invoiceFor(order.id);
        if (invoice && invoice.state !== "expired") await reconcile(invoice);
      }
      if (order?.status === "paid") {
        const grant = store.paymentToCheck(order.id);
        if (grant) await reconcile(store.invoiceByRef(grant.invoice_ref));
      }
      return current(account);
    },
    notify(form) {
      let invoice;
      return acceptPaykeeperNotice(form, {
        secret, currency: "RUB",
        findAttempt(ref) {
          invoice = store.invoiceByRef(ref);
          return invoice?.invoice && { ...invoice, id: invoice.attempt_id };
        },
        async applyPayment({ paymentId }) {
          if (!await verifyPayment(invoice, paymentId)) throw new AppError(409, "Списание ещё не подтверждено.");
        },
      });
    },
    async sweep() {
      for (const invoice of store.invoicesToCheck(now() - 30_000, now() - 15 * 60_000)) await reconcile(invoice);
    },
  };
}
