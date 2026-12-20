import { existingInvoiceSbpLink } from "../paykeeper-sbp.mjs";
import { createHash } from "node:crypto";
import { openLearningStore } from "./store.mjs";
import { createLearningDialog } from "./dialog.mjs";
import { createOwner } from "./owner.mjs";
import { createBetaLegalFlow } from "./legal.mjs";
import { createGrants } from "./grants.mjs";
import { createFamily } from "./family.mjs";
import { createProfiles } from "./profile.mjs";
import { createBlocks } from "./blocks.mjs";
import { createOutbox } from "./outbox.mjs";
import { createReminders } from "./reminders.mjs";
import { createAudience } from "./audience.mjs";
import { createSupport } from "./support.mjs";
import { learningPaykeeper } from "./paykeeper.mjs";
import { screen, button, menu, course } from "./ui.mjs";
import { day } from "./time.mjs";

export function createLearningApplication(path, {
  secret, botId, username, media, legalDocuments, adminIds = new Set(), ownerIds = new Set(), enabled = false, remindersEnabled = enabled, now, config, payment, excludedRecipient, simulatedPayment = false,
} = {}) {
  const store = openLearningStore(path, { secret, now, config });
  try {
    let support;
    const liveTest = payment?.mode === "paykeeper-live-test";
    const additionalTester = liveTest ? payment.additionalAllowedOwner : undefined;
    const liveTesterIds = liveTest ? new Set([payment.allowedOwner]) : undefined;
    if (additionalTester !== undefined) liveTesterIds.add(additionalTester);
    const allowed = id => !liveTesterIds || liveTesterIds.has(id);
    const outbox = createOutbox(store, { authorizeReconciliation: id => support?.authorized(id, "orders") === true, excludedRecipient, allowedRecipients: liveTesterIds });
    const family = createFamily(store, { username, remindersEnabled, authorizeRepair: (id) => support?.authorized(id, "orders") });
    const grants = createGrants(store, { family, outbox, authorize: id => ownerIds.has(id) });
    const profiles = createProfiles(store, family.access);
    const blocks = createBlocks(store, { access: family.access, media, remindersEnabled, profile: profiles.profile, enqueue: outbox.enqueue });
    const reminders = createReminders(store, { family, profiles, blocks, outbox, enabled: remindersEnabled, marketingEnabled: enabled, username });
    support = createSupport(store, { family, outbox, adminIds, legalDocuments, homeworkView: (id, blockId, enrollmentId) => {
      const member = family.access(id);
      if (!member || member.role === "locked" || (enrollmentId && member.id !== enrollmentId)) return;
      if (["shared", "athlete"].includes(member.role) && !store.one("SELECT 1 FROM learning_rules_acceptance WHERE account_id=? AND enrollment_id=? AND version=1", id, member.id)) return;
      return { enrollmentId: member.id, view: blocks.handle({ id, action: `homework:${blockId}` }) };
    } });
    const audience = createAudience(store, { family, authorize: support.authorized, enabled });
    const owner = createOwner(store, { ownerIds, grants, audience, username });
    const onPurchase = (id, member, firstPurchase) => {
      if (firstPurchase) family.initializeChoice(member);
      audience.cancelCampaign(id);
      outbox.enqueue({ key: `payment-open:${member.order_id}`, recipient: id, kind: "payment", data: { order_id: member.order_id } });
      if (firstPurchase && (["athlete", "shared"].includes(family.access(id)?.role) || member.buyer_role === "parent")) {
        const paidAt = store.one("SELECT paid_at FROM orders WHERE id=?", member.order_id).paid_at;
        outbox.enqueue({ key: `training-setup:${member.id}:${id}`, recipient: id, kind: "training-setup", dueAt: paidAt + 7 * day, expiresAt: paidAt + 8 * day, data: { enrollment_id: member.id } });
      }
    };
    const betaLegal = createBetaLegalFlow(store, { legalDocuments, ownerIds, username, additionalTester });
    const payments = payment ? learningPaykeeper(store, payment, { onPurchase, canIssue: betaLegal?.canIssue ?? (additionalTester === undefined ? undefined : id => id !== additionalTester),
      onInvoice: (id, orderId) => outbox.enqueue({ key: `payment-invoice:${orderId}`, recipient: id, kind: "payment-invoice", data: { order_id: orderId } }),
      onReceipt: (id, orderId) => outbox.enqueue({ key: `payment-receipt:${orderId}`, recipient: id, kind: "payment-receipt", data: { order_id: orderId } }),
    }) : undefined;
    const dialog = createLearningDialog(store, {
      botId, media, betaLegal, handlers: [owner.handle, support.handle, family.handle, profiles.handle, blocks.handle, reminders.handle, audience.handle],
      onPurchase, onFreePurchase: (id, orderId, role) => { const member=grants.redeemPromotion(id,orderId,role); family.initializeChoice(member); audience.cancelCampaign(id); return member; }, simulatedPayment, onPaymentRequest: (id, orderId, role, contact) => payments?.reserve(id, orderId, role, contact),
      needsPaymentContact: orderId => payment?.fiscalProfile === "service_full_no_vat" && !store.one("SELECT 1 FROM learning_provider_invoices WHERE order_id=?", orderId), isFamilyGuest: family.hasInviteHistory, marketingEnabled: enabled, remindersEnabled, externalPayments: Boolean(payments), liveTestPayment: ["paykeeper-live-test", "paykeeper-live"].includes(payment?.mode),
      access: family.access,
    });
    let wakePayment = () => {}, wakeOutbox = () => {};
    const sbpEnabled = ["paykeeper-live-test", "paykeeper-live"].includes(payment?.mode) && payment.sbpEnabled === true;
    const activeSbpInvoice = (id, role, orderId) => store.one(`SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
      WHERE o.id=? AND o.buyer_id=? AND o.buyer_role=? AND o.status='pending' AND o.expires_at>?
      AND i.owner_id=o.buyer_id AND i.buyer_role=o.buyer_role AND i.amount=o.amount AND (?=0 OR i.amount=10000) AND i.currency='RUB'
      AND i.invoice IS NOT NULL AND i.payment_id IS NULL AND i.expires_at>?`, orderId, id, role, store.now(), liveTest ? 1 : 0, store.now());
    const sbpButton = (role, orderId) => button("Оплатить через СБП", `sbp-${role}:${orderId}`);
    const handlePayment = payments ? (...args) => {
      const sbp = /^sbp-(parent|athlete):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(args[1] ?? '');
      if (sbp) {
        const [id, , , context] = args;
        if (!sbpEnabled || !allowed(id) || context?.chatType !== 'private' || context.chat?.id !== id || context.user?.id !== id || context.user?.is_bot === true) return;
        const invoice = activeSbpInvoice(id, sbp[1], sbp[2]);
        if (!invoice) return screen("Счёт недоступен. Откройте заказ снова.", [menu]);
        return existingInvoiceSbpLink({ terminal: payment.terminal, invoiceId: invoice.invoice, fetcher: payment.sbpFetcher }).then(link => {
          const current = activeSbpInvoice(id, sbp[1], sbp[2]);
          if (!current || current.invoice !== invoice.invoice) return screen("Счёт недоступен. Откройте заказ снова.", [menu]);
          return screen("Откройте ссылку СБП. При включённом VPN страница оплаты картой или переход в банк через СБП могут не открыться.", [{ text: "Открыть СБП", url: link }], [{ text: "💳 Оплатить картой", url: current.url }], [menu]);
        }).catch(() => {
          const current = activeSbpInvoice(id, sbp[1], sbp[2]);
          return current ? screen("СБП сейчас недоступна. Используйте оплату картой.", [{ text: "💳 Оплатить картой", url: current.url }], [menu]) : screen("Счёт недоступен. Откройте заказ снова.", [menu]);
        });
      }
      if (["demo-preview", "public-demo", "sandbox"].includes(payment.mode) && args[1] === "start" && args[2] === "payment") args[1] = "course";
      if (args[1] === "course") {
        const paid = store.one("SELECT id FROM orders WHERE buyer_id=? AND status='paid'", args[0]);
        if (paid) return payments.refresh(args[0], paid.id).catch(() => {}).then(() => dialog(...args));
      }
      const result = dialog(...args);
      if (!result?.paymentRequest) return result;
      const { orderId, role } = result.paymentRequest;
      const invoice = store.one("SELECT * FROM learning_provider_invoices WHERE order_id=?", orderId);
      const order = store.one("SELECT * FROM orders WHERE id=? AND buyer_id=?", orderId, result.paymentRequest.owner);
      if (!invoice || !order || (liveTest && order.amount !== 10000) || order.status !== 'pending' || order.expires_at <= store.now() || invoice.owner_id !== order.buyer_id || invoice.order_id !== order.id || invoice.amount !== order.amount || invoice.currency !== 'RUB' || invoice.buyer_role !== order.buyer_role || invoice.buyer_role !== role) {
        return screen("Вариант оплаты изменился. Отмените этот заказ и создайте новый счёт.", [button("Отменить заказ", "void:" + orderId)], [menu]);
      }
      const ready = invoice.invoice && invoice.expires_at > store.now();
      if (!ready) wakePayment();
      const showCheck = invoice && (invoice.issue_error || store.now() - invoice.created_at >= 90_000);
      return screen(ready ? (payment.mode === "demo-preview" ? (payment.method === "card" ? "Тестовая карта PayKeeper, 10 ₽ условно. На шлюзе используйте заполненные тестовые данные, пройдите капчу и завершите оплату. После подтверждения бот пришлёт уведомление и откроет курс." : "Тестовый СБП, 10 ₽ условно. На шлюзе пройдите капчу и завершите оплату. После подтверждения бот откроет курс.") : (sbpEnabled ? "Счёт готов. При включённом VPN страница оплаты картой или переход в банк через СБП могут не открыться. После подтверждения оплаты бот откроет курс." : "Счёт готов. После подтверждения оплаты бот пришлёт сообщение и откроет курс.")) : (invoice?.issue_error && invoice.issue_attempted ? "Статус счёта уточняется. Если ссылка не появится, обратитесь в поддержку: повторное создание не выполняется." : "Счёт готовится и проверяется. Бот пришлёт ссылку, когда она будет готова."),
        ready && [{ text: sbpEnabled ? "💳 Оплатить картой" : "💳 Перейти к оплате", url: invoice.url }],
        ready && sbpEnabled && [sbpButton(role, orderId)],
        showCheck && [button("Проверить оплату", "provider-" + role + ":" + orderId)],
        [button("Назад", "order-view:" + orderId)], [menu]);
    } : (...args) => {
      const result = dialog(...args);
      if (simulatedPayment && result?.text && /^(?:pay-(?:parent|athlete):|purchase-complete)/.test(args[1])) result.text = "Тестовая оплата: списания не было.\n\n" + result.text;
      return result;
    };
    const handle = (id, action, input, context) => {
      if (!allowed(id)) return;
      if (additionalTester !== undefined && id === additionalTester && (!betaLegal || context?.chatType !== "private" ||
        context.chat?.type !== "private" || context.chat.id !== id || context.user?.id !== id || context.user.is_bot === true)) return;
      const deepBlock = /^deep-block:([A-Za-z0-9_-]{1,55})$/.exec(action);
      const token = deepBlock && /^h_([a-f0-9]{32})$/.exec(deepBlock[1]);
      if (token) {
        const member = family.access(id);
        const matches = member ? store.curriculum(member.id).lessons.filter(lesson =>
          createHash("sha256").update(lesson.id).digest("hex").slice(0, 32) === token[1]) : [];
        if (matches.length !== 1) return handlePayment(id, "course", input, context);
        action = "block:" + matches[0].id;
      } else if (deepBlock) action = "block:" + deepBlock[1];
      return handlePayment(id, action, input, context);
    };

    function isPaymentCheck(id, action) {
      if (!payments || !allowed(id)) return false;
      const match = /^provider-(parent|athlete):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(action ?? '');
      if (!match) return false;
      return Boolean(store.one(`SELECT 1 FROM orders o JOIN learning_provider_invoices i ON i.order_id=o.id
        WHERE o.id=? AND o.buyer_id=? AND o.buyer_role=? AND o.status IN ('pending','paid')
        AND i.owner_id=o.buyer_id AND i.buyer_role=o.buyer_role AND i.amount=o.amount AND i.currency='RUB' AND i.invoice IS NOT NULL`,match[2],id,match[1]));
    }
    function checkPayment(id, action) {
      if (!isPaymentCheck(id, action)) return;
      const [,role,orderId]=/^provider-(parent|athlete):(.+)$/.exec(action);
      payments.requestCheck(id,orderId,role)?.catch(() => {}).finally(() => wakeOutbox());
    }

    function isInvoiceNotice(id, messageId, action) {
      if (!payments || !allowed(id) ||
          !Number.isSafeInteger(messageId) || messageId <= 0 || typeof action !== "string") return false;
      const match = /^(provider|sbp)-(parent|athlete):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(action);
      if (!match || (match[1] === "sbp" && !sbpEnabled)) return false;
      const [, , role, orderId] = match;
      return Boolean(store.one(`SELECT 1 FROM outbox b
        JOIN orders o ON o.id=json_extract(b.data,'$.order_id')
        JOIN learning_provider_invoices i ON i.order_id=o.id
        WHERE b.key=? AND b.kind='payment-invoice' AND b.status='sent' AND b.recipient=? AND b.message_id=?
          AND o.id=? AND o.buyer_id=? AND o.buyer_role=? AND i.owner_id=o.buyer_id AND i.buyer_role=o.buyer_role
          AND i.amount=o.amount AND i.currency='RUB' AND i.invoice IS NOT NULL`,
        `payment-invoice:${orderId}`, id, messageId, orderId, id, role));
    }

    function prepareNotice(job) {
            if (!allowed(job.recipient)) return;
            if (job.kind === "payment-receipt") {
              const receipt = store.one("SELECT i.receipt_url FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id WHERE i.order_id=? AND i.owner_id=? AND i.receipt_url IS NOT NULL AND o.status='paid'", job.data.order_id, job.recipient);
              if (!receipt) return;
              return { text: "Чек об оплате готов.", reply_markup: { inline_keyboard: [[{ text: "🧾 Открыть чек", url: receipt.receipt_url }]] } };
            }
            if (job.kind === "payment-invoice") {
              const invoice = store.one("SELECT i.* FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id WHERE i.order_id=? AND i.owner_id=? AND i.invoice IS NOT NULL AND i.expires_at>? AND o.expires_at>? AND o.status='pending' AND o.buyer_id=i.owner_id AND o.amount=i.amount AND i.currency='RUB' AND o.buyer_role=i.buyer_role", job.data.order_id, job.recipient, store.now(), store.now());
              if (!invoice) return;
              return { text: sbpEnabled ? "Счёт готов. При включённом VPN страница оплаты картой или переход в банк через СБП могут не открыться. После оплаты бот откроет курс." : "Счёт готов. После оплаты бот откроет курс.", reply_markup: { inline_keyboard: [[{ text: sbpEnabled ? "💳 Оплатить картой" : "💳 Перейти к оплате", url: invoice.url }], ...(sbpEnabled && (!liveTest || invoice.amount === 10000) ? [[sbpButton(invoice.buyer_role, invoice.order_id)]] : []), [button("Статус счёта", "provider-" + invoice.buyer_role + ":" + invoice.order_id)]] } };
            }
            if (job.kind === "grant-open") {
              const access = family.access(job.recipient);
              if (!access || access.id !== job.data.enrollment_id || !family.activeEnrollment(access.id) || !store.one("SELECT 1 FROM learning_grant_audit WHERE id=? AND operation IN ('grant','promotion') AND enrollment_id=? AND target_id=? AND NOT EXISTS (SELECT 1 FROM learning_grant_audit later WHERE later.enrollment_id=learning_grant_audit.enrollment_id AND later.operation='revoke' AND later.rowid>learning_grant_audit.rowid)", job.data.audit_id, access.id, job.recipient)) return;
              return { text: "🎉 Доступ к курсу открыт." + (remindersEnabled ? "\n\nУчебные уведомления включены по умолчанию. Их можно настроить или выключить в настройках." : ""), reply_markup: username && { inline_keyboard: [[{ text: "📚 Открыть курс", url: "https://t.me/" + username + "?start=go_course" }]] } };
            }
            if (job.kind === "payment") {
              const order = store.one("SELECT * FROM orders WHERE id=? AND buyer_id=? AND status='paid'", job.data.order_id, job.recipient);
              const access = family.access(job.recipient);
              if (!order || !access || access.order_id !== order.id || access.role === "locked") return;
              return { text: (simulatedPayment ? "Тестовая оплата: списания не было. Доступ к курсу открыт." : "Доступ к курсу открыт") + (remindersEnabled ? "\n\nУчебные уведомления включены по умолчанию. Их можно настроить или выключить в настройках." : "") + (["athlete", "shared"].includes(access.role) ? "\n\nЕсли хотите настроить позже, откройте «Настройки» → «Расписание тренировок»." : ""), reply_markup: username && { inline_keyboard: [
                [{ text: "📚 Открыть курс", url: "https://t.me/" + username + "?start=go_course" }],
                ...(["athlete", "shared"].includes(access.role) ? [[{ text: "📅 Настроить тренировки", url: "https://t.me/" + username + "?start=go_training" }]] : []),
              ] } };
            }
            if (job.kind === "reply") {
              const reply = support.preparation(job);
              if (!reply) return;
              return { ...reply, reply_markup: username && { inline_keyboard: [[{ text: "💬 Открыть обращение", url: "https://t.me/" + username + "?start=go_ticket_" + reply.ticketId }]] } };
            }
            return reminders.preparation(job);
    }

    function startWorker(call, interval = 30_000) {
      let running, paymentRunning, stopped = false, paymentWake = false;
      const tick = () => {
        if (stopped || running) return;
        running = Promise.resolve().then(async () => {
          store.expire(); outbox.purgeUpdates(); reminders.plan();
          await outbox.tick(call, prepareNotice);
        }).catch(() => console.warn("Не удалось обработать очередь курса."))
          .finally(() => { running = undefined; });
      };
      const paymentTick = () => {
        if (stopped || !payments) return;
        if (paymentRunning) { paymentWake = true; return; }
        paymentWake = false;
        paymentRunning = Promise.resolve().then(() => payments.reconcile())
          .catch(() => console.warn("Не удалось проверить счета курса."))
          .finally(() => { paymentRunning = undefined; if (!stopped) { tick(); if (paymentWake) paymentTick(); } });
      };
      wakePayment = paymentTick;
      wakeOutbox = tick;
      const timer = setInterval(() => { tick(); paymentTick(); }, interval).unref();
      tick(); paymentTick();
      return async () => { stopped = true; wakePayment = () => {}; wakeOutbox = () => {}; clearInterval(timer); await Promise.all([running, paymentRunning]); };
    }
    return { handle, payments, startWorker, prepareNotice, isInvoiceNotice, isPaymentCheck, checkPayment, store, family, grants, profiles, blocks, outbox, reminders, support, audience, close: store.close };
  } catch (error) {
    store.close();
    throw error;
  }
}
