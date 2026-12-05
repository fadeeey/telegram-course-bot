import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

if (process.env.TELEGRAM_COURSE_MODE !== "demo") {
  throw new Error("Сброс доступен в деморежиме Telegram.");
}

const directory = dirname(process.env.TELEGRAM_STATE_FILE || "var/telegram-offset.json");
const files = readdirSync(directory).filter((name) => /^telegram-course-\d+\.sqlite$/.test(name));
if (files.length !== 1) throw new Error("Не удалось однозначно выбрать базу демобота.");

const args = process.argv.slice(2);
const pending = args[0] === "--pending";
const requestedId = args[pending ? 1 : 0] ?? null;
const database = new DatabaseSync(join(directory, files[0]), { timeout: 5000 });
try {
  database.exec("BEGIN IMMEDIATE");
  try {
    const candidates = database.prepare(`SELECT o.id FROM orders o
      WHERE o.course_id='demo' AND o.status=? AND (? IS NULL OR o.id=?) AND (?=0 OR NOT EXISTS (
        SELECT 1 FROM attempts a JOIN payments p ON p.attempt_id=a.id WHERE a.order_id=o.id
      )) LIMIT 2`).all(pending ? "pending" : "refunded", requestedId, requestedId, pending ? 1 : 0);
    if (candidates.length !== 1) {
      throw new Error("Нужен номер конкретного " + (pending ? "неоплаченного" : "возвращённого") + " тестового заказа из «Мой курс».");
    }
    database.prepare("UPDATE orders SET course_id='archived-demo:' || id WHERE id=?").run(candidates[0].id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  console.log("Тестовый заказ сохранён в истории. Можно создать новый.");
} finally {
  database.close();
}
