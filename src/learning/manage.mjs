import { randomBytes } from "node:crypto";
import { openLearningStore } from "./store.mjs";
import { day } from "./time.mjs";

const [path, command, argument, count = "1", days = "30"] = process.argv.slice(2);
const secret = process.env.LEARNING_SECRET;
if (!path || !/^[a-f0-9]{64}$/i.test(secret ?? "")) {
  console.error("Укажите путь к локальной базе курса и настройте LEARNING_SECRET.");
  process.exitCode = 2;
} else {
  let store;
  try {
    store = openLearningStore(path, { secret });
    if (command === "list") {
      for (const row of store.all("SELECT id,campaign,use_limit,expires_at,revoked FROM promo_codes ORDER BY campaign,id")) console.log(JSON.stringify(row));
    } else if (command === "revoke" && /^[a-f0-9-]{36}$/.test(argument ?? "")) {
      if (!store.revokePromo(argument).changes) throw new Error("code_not_found");
      console.log("Промокод отключён для новых заказов.");
    } else if (["issue", "group"].includes(command) && /^[a-z0-9_-]{1,40}$/i.test(argument ?? "") &&
      /^\d{1,3}$/.test(count) && Number(count) >= 1 && /^\d{1,3}$/.test(days) && Number(days) >= 1) {
      const expiresAt = store.now() + Number(days) * day;
      const issued = store.tx(() => Array.from({ length: command === "issue" ? Number(count) : 1 }, () => {
        const code = "AMD-" + randomBytes(10).toString("hex").toUpperCase();
        const id = store.createPromo({ code, campaign: argument, limit: command === "issue" ? 1 : Number(count),
          expiresAt, kind: command === "issue" ? "single" : "group" });
        return { id, code };
      }));
      for (const row of issued) console.log(row.id + " " + row.code);
    } else {
      throw new Error("usage");
    }
  } catch {
    console.error("Команды: list, revoke ID, issue ГРУППА КОЛИЧЕСТВО ДНЕЙ, group ГРУППА ЛИМИТ ДНЕЙ.");
    process.exitCode = 2;
  } finally {
    store?.close();
  }
}
