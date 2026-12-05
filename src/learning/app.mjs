import { createHash } from "node:crypto";
import { openLearningStore } from "./store.mjs";
import { createLearningDialog, purchaseCompleteScreen } from "./dialog.mjs";
import { createFamily } from "./family.mjs";
import { createProfiles } from "./profile.mjs";
import { createBlocks } from "./blocks.mjs";
import { createOutbox } from "./outbox.mjs";
import { createReminders } from "./reminders.mjs";
import { createAudience } from "./audience.mjs";
import { createSupport } from "./support.mjs";
import { learningPaykeeper } from "./paykeeper.mjs";
import { screen, button, menu, course } from "./ui.mjs";

export function createLearningApplication(path, {
  secret, botId, username, media, adminIds = new Set(), enabled = false, now, config, payment, excludedRecipient,
} = {}) {
  const store = openLearningStore(path, { secret, now, config });
  try {
    let support;
    const outbox = createOutbox(store, { authorizeReconciliation: id => support?.authorized(id, "orders") === true, excludedRecipient });
    const family = createFamily(store, { username, authorizeRepair: (id) => support?.authorized(id, "orders") });
    const profiles = createProfiles(store, family.access);
    const blocks = createBlocks(store, { access: family.access, media, profile: profiles.profile, enqueue: outbox.enqueue });
    const reminders = createReminders(store, { family, profiles, blocks, outbox, enabled, username });
    support = createSupport(store, { family, outbox, adminIds, homeworkView: (id, blockId, enrollmentId) => {
      const member = family.access(id);
      if (!member || member.role === "locked" || (enrollmentId && member.id !== enrollmentId)) return;
      if (["shared", "athlete"].includes(member.role) && !store.one("SELECT 1 FROM learning_rules_acceptance WHERE account_id=? AND enrollment_id=? AND version=1", id, member.id)) return;
      return { enrollmentId: member.id, view: blocks.handle({ id, action: `homework:${blockId}` }) };
    } });
    const audience = createAudience(store, { family, authorize: support.authorized, enabled });
    const onPurchase = (id, member) => {
      audience.cancelCampaign(id);
      outbox.enqueue({ key: `payment-open:${member.order_id}`, recipient: id, kind: "payment", data: { order_id: member.order_id } });
    };
    const payments = payment ? learningPaykeeper(store, payment, { onPurchase }) : undefined;
    const dialog = createLearningDialog(store, {
      botId, media, handlers: [support.handle, family.handle, profiles.handle, blocks.handle, reminders.handle, audience.handle],
      onPurchase, isFamilyGuest: family.hasInviteHistory, marketingEnabled: enabled, externalPayments: Boolean(payments),
      access: family.access,
    });
    const handlePayment = payments ? async (...args) => {
      if (args[1] === "course") {
        const paid = store.one("SELECT id FROM orders WHERE buyer_id=? AND status='paid'", args[0]);
        if (paid) { try { await payments.refresh(args[0], paid.id); } catch { /* keep existing access until provider confirms otherwise */ } }
      }
      if (["demo-preview", "public-demo", "sandbox"].includes(payment.mode) && args[1] === "start" && args[2] === "payment") {
        const pending = store.one("SELECT id FROM orders WHERE buyer_id=? AND status='pending' ORDER BY expires_at DESC LIMIT 1", args[0]);
        if (pending) { try { await payments.refresh(args[0], pending.id); } catch {} }
        args[1] = "course";
      }
      const result = dialog(...args);
      if (!result?.paymentRequest) return result;
      try {
        await payments.refresh(result.paymentRequest.owner, result.paymentRequest.orderId);
        if (store.one("SELECT status FROM orders WHERE id=?", result.paymentRequest.orderId)?.status === "paid") {
          return purchaseCompleteScreen(store, store.one("SELECT * FROM enrollments WHERE order_id=?", result.paymentRequest.orderId));
        }
        const { url } = await payments.issue(result.paymentRequest.owner, result.paymentRequest.orderId, result.paymentRequest.role);
        return screen(url ? (payment.mode === "demo-preview" ? (payment.method === "card" ? "Тестовая карта PayKeeper, 10 ₽ условно. На шлюзе используйте заполненные тестовые данные, пройдите капчу и завершите оплату. После подтверждения бот пришлёт уведомление и откроет курс." : "Тестовый СБП, 10 ₽ условно. На шлюзе пройдите капчу и завершите оплату. После подтверждения бот откроет курс.") : "Счёт готов. После подтверждения оплаты бот пришлёт сообщение и откроет курс.") : "Счёт проверяется. Попробуйте открыть его позже.",
          url && [{ text: "Перейти к оплате", url }], [button("Проверить статус", "provider-" + result.paymentRequest.role + ":" + result.paymentRequest.orderId)], [button("Назад", "order-view:" + result.paymentRequest.orderId)], [menu]);
      } catch {
        return screen("Платёж временно недоступен. Попробуйте позже.", [menu]);
      }
    } : dialog;
    const handle = (id, action, input, context) => {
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

    function prepareNotice(job) {
            if (job.kind === "payment") {
              const order = store.one("SELECT * FROM orders WHERE id=? AND buyer_id=? AND status='paid'", job.data.order_id, job.recipient);
              const access = family.access(job.recipient);
              if (!order || !access || access.order_id !== order.id || access.role === "locked") return;
              return { text: "Доступ к курсу открыт", reply_markup: username && { inline_keyboard: [[{ text: "Открыть курс", url: "https://t.me/" + username + "?start=go_course" }]] } };
            }
            if (job.kind === "reply") {
              const reply = support.preparation(job);
              if (!reply) return;
              return { ...reply, reply_markup: username && { inline_keyboard: [[{ text: "Открыть обращение", url: "https://t.me/" + username + "?start=go_ticket_" + reply.ticketId }]] } };
            }
            return reminders.preparation(job);
    }

    function startWorker(call, interval = 30_000) {
      let running;
      const tick = () => {
        if (running) return;
        running = Promise.resolve().then(async () => {
          store.expire();
          outbox.purgeUpdates();
          reminders.plan();
          await outbox.tick(call, prepareNotice);
          if (payments) {
            try { await payments.reconcile(); } catch { console.warn("Не удалось проверить счета курса."); }
            await outbox.tick(call, prepareNotice);
          }
        }).catch(() => console.warn("Не удалось обработать очередь курса."))
          .finally(() => { running = undefined; });
      };
      const timer = setInterval(tick, interval).unref();
      tick();
      return async () => {
        clearInterval(timer);
        await running;
      };
    }
    return { handle, payments, startWorker, prepareNotice, store, family, profiles, blocks, outbox, reminders, support, audience, close: store.close };
  } catch (error) {
    store.close();
    throw error;
  }
}
