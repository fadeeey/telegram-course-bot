import { purchaseReminderSeries, currentPurchaseReminder } from "./purchase-reminders.mjs";
import { machines } from "../architecture/contracts.mjs";
import { day, minute } from "./time.mjs";
import { migrate } from "./ui.mjs";

const deliveryMachine = machines.find(machine => machine.id === "delivery");
const transition = (from,to) => { const selected=deliveryMachine.transition(from,to); if (!selected) throw new Error("Недопустимый переход очереди."); return selected; };
const priorities = { reply: 0, "family-review": 0, "grant-open": 0, payment: 0, "payment-invoice": 0, "payment-receipt": 0, "block-open": 1, "training-setup": 1, training: 3, homework: 3, habit: 3, checkin: 3, "parent-report": 3, "parent-progress": 3, marketing: 4 };

export function createOutbox(store, { authorizeReconciliation = () => false, canSendParent, excludedRecipient, allowedRecipients } = {}) {
  migrate(store, "outbox-1", `
    CREATE TABLE outbox (
      key TEXT PRIMARY KEY, recipient INTEGER NOT NULL, kind TEXT NOT NULL, priority INTEGER NOT NULL,
      due_at INTEGER NOT NULL, expires_at INTEGER, data TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      leased_until INTEGER, sent_at INTEGER, message_id INTEGER
    ) STRICT;
    CREATE INDEX outbox_ready ON outbox (status, due_at, priority);
    CREATE TABLE blocked_chats (account_id INTEGER PRIMARY KEY, at INTEGER NOT NULL) STRICT;
  `);

  migrate(store, "outbox-temporary-history-1", `
    CREATE TABLE outbox_temporary_history (recipient INTEGER NOT NULL, message_id INTEGER NOT NULL,
      retired_at INTEGER, PRIMARY KEY(recipient,message_id)) STRICT;
  `);
  async function retireTemporary(call, recipient, except) {
    for (const row of store.all("SELECT message_id FROM outbox_temporary_history WHERE recipient=? AND retired_at IS NULL", recipient)) {
      if (row.message_id === except) continue;
      try {
        await call("deleteMessage", { chat_id: recipient, message_id: row.message_id });
        store.run("UPDATE outbox_temporary_history SET retired_at=? WHERE recipient=? AND message_id=? AND retired_at IS NULL", store.now(), recipient, row.message_id);
      } catch { /* Delivery and navigation are independent of cleanup. */ }
    }
  }

  // Keep ambiguous deliveries for manual review. A retired campaign is never retried.
  store.run(`UPDATE outbox SET status=CASE WHEN status='leased' THEN 'uncertain' ELSE 'cancelled' END,
    leased_until=NULL WHERE kind='marketing' AND status IN ('pending','leased')
    AND (? IS NULL OR json_extract(data,'$.series') IS NOT ?)`, purchaseReminderSeries, purchaseReminderSeries);

  function enqueue({ key, recipient, kind, dueAt = store.now(), expiresAt = null, data = {} }) {
    if (kind === "marketing" && !currentPurchaseReminder(data)) return {changes:0};
    if (!Object.hasOwn(priorities, kind)) throw new Error("Неизвестный тип уведомления");
    return store.run("INSERT OR IGNORE INTO outbox (key,recipient,kind,priority,due_at,expires_at,data) VALUES (?,?,?,?,?,?,?)",
      key, recipient, kind, priorities[kind], dueAt, expiresAt, JSON.stringify(data));
  }
  function trace(job, t) { store.event("architecture_transition", job.recipient, {machineId:"delivery",transitionId:t.id,ruleIds:t.ruleIds,effects:t.effects,jobKey:job.key}); }
  const recipientFilter = allowedRecipients ? JSON.stringify([...allowedRecipients]) : null;
  function claim(onlyKey = null) {
    return store.tx(() => {
      const now = store.now();
      // A process can die after Telegram accepted the send. Keep that attempt visible.
      transition("leased","uncertain");
      store.run("UPDATE outbox SET status='uncertain' WHERE status='leased' AND leased_until<=?", now);
      transition("pending","cancelled");
      store.run("UPDATE outbox SET status='cancelled' WHERE status='pending' AND expires_at<=?", now);
      const job = store.one("SELECT * FROM outbox WHERE status='pending' AND due_at<=? AND (? IS NULL OR key=?) AND (? IS NULL OR recipient<>? OR kind='block-open') AND (? IS NULL OR recipient IN (SELECT value FROM json_each(?))) ORDER BY priority,due_at,key LIMIT 1", now, onlyKey, onlyKey, excludedRecipient ?? null, excludedRecipient ?? null, recipientFilter, recipientFilter);
      if (!job) return;
      const t=transition("pending","leased");
      store.run("UPDATE outbox SET status='leased',leased_until=?,attempts=attempts+1 WHERE key=?", now + 2 * minute, job.key);
      trace(job,t);
      return { ...job, data: JSON.parse(job.data) };
    });
  }
  const finish = (job, status) => { const t=transition("leased",status); const result=store.run("UPDATE outbox SET status=?,leased_until=NULL WHERE key=? AND status='leased'", status, job.key); if(result.changes) trace(job,t); return result; };
  const move = (job, dueAt, target = job.recipient) => { const t=transition("leased","pending"); const result=store.run("UPDATE outbox SET status='pending',due_at=?,recipient=?,leased_until=NULL WHERE key=? AND status='leased'", dueAt, target, job.key); if(result.changes) trace(job,t); return result; };
  // A deferred preview delivery has not been attempted and must not consume retry budget.
  const deferPreview = (job, target = job.recipient) => {
    const t = transition("leased", "pending");
    const result = store.run("UPDATE outbox SET status='pending',due_at=?,recipient=?,attempts=MAX(attempts-1,0),leased_until=NULL WHERE key=? AND status='leased'", store.now() + minute, target, job.key);
    if (result.changes) trace(job, t);
  };
  const blocked = (account) => Boolean(store.one("SELECT account_id FROM blocked_chats WHERE account_id=?", account));
  const suppressed = (account) => store.account(account)?.deleted_at != null ||
    (Boolean(store.one("SELECT 1 FROM sqlite_master WHERE name='deletion_requests' AND type='table'")) &&
      Boolean(store.one("SELECT 1 FROM deletion_requests WHERE account_id=? AND status IN ('requested','reviewed','erased')", account)));
  const updateBlocked = (account, isBlocked) => isBlocked
    ? store.run("INSERT OR REPLACE INTO blocked_chats VALUES (?,?)", account, store.now())
    : store.run("DELETE FROM blocked_chats WHERE account_id=?", account);
  function tick(call, prepare, onlyKey) {
    return (async () => {
      for (let index = 0; index < 8; index++) {
        const job = claim(onlyKey);
        if (!job) return;
        if (job.kind === "marketing" && !currentPurchaseReminder(job.data)) { finish(job, "cancelled"); continue; }
        let notice;
        try {
          notice = prepare(job);
        } catch {
          if (job.recipient === excludedRecipient) deferPreview(job);
          else if (job.attempts < 4) move(job, store.now() + minute);
          else finish(job, "failed");
          continue;
        }
        if (!notice) { if (job.recipient === excludedRecipient) deferPreview(job); else finish(job, "cancelled"); continue; }
        const recipient = notice.recipient ?? job.recipient;
        if (allowedRecipients && !allowedRecipients.has(recipient)) { finish(job, "cancelled"); continue; }
        if (recipient === excludedRecipient) { deferPreview(job, recipient); continue; }
        if (suppressed(recipient)) { finish(job, "cancelled"); continue; }
        if (notice.dueAt > store.now()) { move(job, notice.dueAt, recipient); continue; }
        if (canSendParent && ["parent-progress","parent-report"].includes(job.kind) && !canSendParent(recipient,job.data)) {
          finish(job, "cancelled"); continue;
        }
        if (blocked(recipient)) { finish(job, "undeliverable"); continue; }
        try {
          const sent = await call("sendMessage", { chat_id: recipient, text: notice.text, reply_markup: notice.reply_markup, ...(job.kind === "family-review" ? {link_preview_options:{is_disabled:true}} : {}), protect_content: true });
          const t=transition("leased","sent");
          const result=store.run("UPDATE outbox SET status='sent',recipient=?,sent_at=?,message_id=?,leased_until=NULL WHERE key=? AND status='leased'",
            recipient, store.now(), sent?.message_id ?? null, job.key);
          if(result.changes) {
            trace(job,t);
            if (job.kind === "payment") {
              const invoice = store.one("SELECT message_id FROM outbox WHERE key=? AND recipient=? AND status='sent'", "payment-invoice:" + job.data.order_id, recipient);
              if (invoice?.message_id && invoice.message_id !== sent?.message_id) {
                try { await call("editMessageReplyMarkup", { chat_id: recipient, message_id: invoice.message_id, reply_markup: { inline_keyboard: [] } }); }
                catch { /* The invoice may already have been deleted. */ }
              }
            }
            if (["training", "homework", "checkin", "marketing"].includes(job.kind) && Number.isSafeInteger(sent?.message_id) && sent.message_id > 0) {
              try {
                store.run("INSERT OR IGNORE INTO outbox_temporary_history(recipient,message_id) VALUES (?,?)", recipient, sent.message_id);
                await retireTemporary(call, recipient, sent.message_id);
              } catch { /* Cleanup cannot change a confirmed delivery. */ }
            }
          }
        } catch (error) {
          if (error.status === 429) {
            move(job, store.now() + Math.max(1, error.retryAfter ?? 5) * 1000, recipient);
            return;
          }
          if (error.status === 403) {
            updateBlocked(recipient, true);
            finish(job, "undeliverable");
          } else finish(job, error.status === 400 ? "failed" : "uncertain");
        }
      }
    })();
  }
  migrate(store, "outbox-reconciliation-1", `
    CREATE TABLE outbox_reconciliation (key TEXT NOT NULL, actor_id INTEGER NOT NULL,
      decision TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
  `);
  function reconcile(actorId, key, decision) {
    return store.tx(() => {
      if (!authorizeReconciliation(actorId)) throw new Error("Недостаточно прав для сверки доставки.");
      if (!["sent", "retry", "cancelled"].includes(decision)) throw new Error("Неизвестное решение сверки.");
      const job = store.one("SELECT status,key,recipient,kind,data FROM outbox WHERE key=?", key);
      if (job?.status !== "uncertain") throw new Error("Отправка не ожидает сверки.");
      if (decision === "retry" && job.kind === "marketing" && !currentPurchaseReminder(JSON.parse(job.data)))
        throw new Error("Напоминания о покупке сейчас недоступны.");
      const target=decision === "retry" ? "pending" : decision;
      const t=transition("uncertain",target);
      store.run("UPDATE outbox SET status=?,leased_until=NULL WHERE key=?", target, key);
      trace(job,t);
      store.run("INSERT INTO outbox_reconciliation VALUES(?,?,?,?)", key, actorId, decision, store.now());
    });
  }
  function purgeUpdates() {
    store.run("DELETE FROM learning_updates WHERE processed_at<?", store.now() - 7 * day);
    store.run("DELETE FROM learning_forms WHERE expires_at<=?", store.now());
  }
  return { enqueue, claim, updateBlocked, blocked, suppressed, tick, purgeUpdates, reconcile, retireTemporary };
}
