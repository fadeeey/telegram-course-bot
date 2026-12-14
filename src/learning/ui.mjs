export function migrate(store, name, sql) {
  store.tx(() => {
    store.run("CREATE TABLE IF NOT EXISTS learning_migrations (name TEXT PRIMARY KEY) STRICT");
    if (store.one("SELECT name FROM learning_migrations WHERE name=?", name)) return;
    store.db.exec(sql);
    store.run("INSERT INTO learning_migrations VALUES (?)", name);
  });
}

export function button(text, action, style) {
  if (Buffer.byteLength(action) > 64) throw new Error("Слишком длинный идентификатор кнопки курса");
  return { text, callback_data: action, ...(style && { style }) };
}

export function screen(text, ...rows) {
  return { text, reply_markup: { inline_keyboard: rows.filter((row) => row?.length) } };
}

export const menu = button("🏠 На главную", "start");
export const course = button("🏠 На главную", "course");
export const buy = button("🛒 Купить курс", "buy", "primary");
export const help = button("💬 Поддержка", "help");
export const rules = button("Правила курса", "rules");
export const money = (amount) => new Intl.NumberFormat("ru-RU").format(amount / 100) + " ₽";

export class LearningError extends Error {}

export const requireThat = (condition, message) => {
  if (!condition) throw new LearningError(message);
};
