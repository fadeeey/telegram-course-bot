import { purchaseReminderSeries } from "./purchase-reminders.mjs";
import { button, help, menu, migrate, money, requireThat, screen } from "./ui.mjs";

const reasons = {
  price: "Высокая стоимость",
  info: "Недостаточно информации",
  fit: "Не уверен, что курс подходит",
  later: "Куплю позже",
  payment: "Проблемы с оплатой",
  other: "Другая причина",
};
const settings = button("Настройки", "settings");

export function createAudience(store, { family, authorize, enabled = false }) {
  migrate(store, "audience-1", `
    CREATE TABLE decline_reasons (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      reason TEXT NOT NULL, recorded_at INTEGER NOT NULL
    ) STRICT;
  `);
  const canOptIn = (id) => enabled && purchaseReminderSeries && store.account(id)?.audience !== "athlete" && !family.access(id) && !family.hasInviteHistory(id);
  function cancelCampaign(id) {
    store.run("UPDATE accounts SET marketing=0 WHERE id=?", id);
    store.run("UPDATE outbox SET status='cancelled' WHERE kind='marketing' AND recipient=? AND status='pending'", id);
  }
  function summary() {
    const byCampaign = store.all(`SELECT category,campaign,count(*) invoices,
      sum(status='paid') paid,sum(CASE WHEN status='paid' THEN amount ELSE 0 END) revenue
      FROM orders GROUP BY category,campaign ORDER BY paid DESC,campaign`);
    const funnel = store.all("SELECT type,count(DISTINCT account_id) n FROM events WHERE type IN ('registration','program_opened','free_video_opened','free_video_confirmed','offer_opened','checkout','payment') GROUP BY type");
    const engagement = store.all(`SELECT json_extract(data,'$.block_id') block,type,count(*) n
      FROM events WHERE type IN ('block_complete','block_completed','homework_status','habit_check') GROUP BY block,type`);
    const bySource = store.all(`SELECT a.source,s.name source_name,count(DISTINCT a.id) reached,
      sum(CASE WHEN o.status='paid' THEN 1 ELSE 0 END) paid
      FROM accounts a LEFT JOIN learning_sources s ON s.id=a.source LEFT JOIN orders o ON o.buyer_id=a.id AND o.status='paid' GROUP BY a.source ORDER BY reached DESC`);
    const skipped = store.all("SELECT reason,count(*) n FROM decline_reasons GROUP BY reason ORDER BY n DESC");
    return { byCampaign, funnel, engagement, bySource, skipped };
  }
  function stats(id) {
    requireThat(authorize(id, "orders"), "Этот раздел доступен администратору.");
    const { byCampaign, funnel, bySource, skipped, engagement } = summary();
    const sections = [
      ["Группы промокодов", byCampaign.slice(0, 18).map((row) => (row.campaign ?? "Без кода") +
        " · оплачено " + row.paid + " из " + row.invoices + " · " + money(row.revenue))],
      ["Источники входа", bySource.map((row) => (row.source_name ?? row.source ?? "Не указан") + " · входов " + row.reached + " · покупок " + row.paid)],
      ["Воронка", funnel.map((row) => row.type + " · " + row.n)],
      ["Блоки и практики", engagement.map((row) => (row.block ?? "Общее") + " · " + row.type + " · " + row.n)],
      ["Причины отказа", skipped.map((row) => reasons[row.reason] + " · " + row.n)],
    ];
    return screen("Статистика предпросмотра\n\n" +
      sections.map(([title, rows]) => title + "\n" + (rows.join("\n") || "Пока нет данных.")).join("\n\n").slice(0, 3800),
    [button("Админка", "support-admin-list:0")], [menu]);
  }
  function handle({ id, action }) {
    if (action === "staff-stats") return stats(id);
    if (action === "marketing:off") {
      cancelCampaign(id);
      return screen("Напоминания о покупке отключены.", [settings, menu]);
    }
    if (action === "marketing:ask" || action === "marketing:on" || action.startsWith("marketing:on:")) {
      const optIn = "marketing:on:" + purchaseReminderSeries;
      if (!enabled || !purchaseReminderSeries || (action !== "marketing:ask" && action !== optIn))
        return screen("Напоминания о покупке сейчас недоступны.", [settings, menu]);
      requireThat(canOptIn(id), "Напоминания о покупке доступны только взрослому покупателю до покупки.");
      if (action === "marketing:ask") return screen("Можно включить два напоминания о курсе. Отключить их можно в «Настройках».",
        [button(store.account(id)?.audience === "adult" ? "Включить напоминания" : "Я взрослый · включить", optIn, "success")],
        [menu, settings]);
      if (!store.account(id).marketing || !store.one("SELECT 1 FROM events WHERE account_id=? AND type='marketing_optin' AND json_extract(data,'$.series')=?", id, purchaseReminderSeries)) {
        store.run("UPDATE accounts SET audience='adult',marketing=1 WHERE id=?", id);
        store.event("marketing_optin", id, { series: purchaseReminderSeries });
      }
      return screen("Напоминания о курсе включены.", [settings, menu]);
    }
    if (action === "decline") return screen("Хотите сказать, почему пока решили отложить покупку? Ответ можно пропустить.",
      ...Object.entries(reasons).map(([key, label]) => [button(label, "decline:" + key)]), [button("Назад", "buy"), help]);
    if (!action.startsWith("decline:")) return;
    const key = action.slice(8);
    requireThat(Object.hasOwn(reasons, key), "Выберите причину из списка.");
    requireThat(!family.access(id), "Курс уже открыт для этого аккаунта.");
    store.run(`INSERT INTO decline_reasons VALUES (?,?,?) ON CONFLICT(account_id)
      DO UPDATE SET reason=excluded.reason,recorded_at=excluded.recorded_at`, id, key, store.now());
    store.event("purchase_declined", id, { reason: key });
    return screen("Спасибо, что поделились. К уроку можно вернуться в любой момент.",
      [button("Смотреть бесплатный урок", "demo")], canOptIn(id) && [button("Напомнить о курсе", "marketing:ask")], [help, menu]);
  }
  return { handle, cancelCampaign, summary };
}
