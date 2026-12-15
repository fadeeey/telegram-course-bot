export function migrate(store, name, sql) {
  store.tx(() => {
    store.run("CREATE TABLE IF NOT EXISTS learning_migrations (name TEXT PRIMARY KEY) STRICT");
    if (store.one("SELECT name FROM learning_migrations WHERE name=?", name)) return;
    store.db.exec(sql);
    store.run("INSERT INTO learning_migrations VALUES (?)", name);
  });
}

// Keep compact numeric/date and time-zone selectors readable; all other labels
// get a single icon. Existing pictographs are left intact.
export function buttonLabel(text, action) {
  if (/^(?:train:(?:day|item):|profile:zone:city:)/.test(action ?? "")) return text;
  if (typeof text !== 'string' || /\p{Extended_Pictographic}/u.test(text)) return text;
  if (/^[○●✓]/.test(text.trim())) return text;
  if (/^(?:[+−-]?\d[\d\s:.,%+−/–-]*|UTC[+−-]?\d{0,2}(?::\d{2})?)$/i.test(text.trim())) return text;
  if (text === 'Программа') return '📚 Программа курса';
  if (/^(?:←\s*)?Назад$/.test(text)) return '🔙 Назад';
  const rules = [
    [/Смотреть бесплатный урок/i,'🎬'], [/Правила курса/i,'📋'], [/Я посмотрел|Выполнил|Всё верно|Понятно|Подтверд/i,'✅'],
    [/Продолжить задание/i,'✍️'], [/Проверить оплату/i,'🔍'], [/Статус счёта|Открыть чек|Подтверждения/i,'🧾'], [/Перейти к оплате|Оплатить|оплат[аы]/i,'💳'],
    [/Написать в поддержку|Нужна помощь|Поддержка|обращени|Ответить|диалог/i,'💬'], [/Назад|Предыдущ|Раньше|К статистике|В панель/i,'🔙'],
    [/На главную/i,'🏠'], [/Далее|Дальше|Следующ/i,'➡️'], [/блок|библиотек|курс|Программа/i,'📚'], [/видео|урок/i,'🎬'],
    [/задани/i,'📝'], [/^Я родитель/i,'👤'], [/^Я спортсмен/i,'🏃'], [/семейн|родител|спортсмен|ребён/i,'👨‍👩‍👧'], [/промокод/i,'🎟️'], [/профил|имя|обращаться к вам/i,'👤'],
    [/настрой|изменить/i,'⚙️'], [/трениров|расписани|ежедневно/i,'📅'], [/уведомлен|напом/i,'🔔'], [/тихи|пауза|позже/i,'⏸️'],
    [/привыч|попробовал/i,'🌱'], [/чек|заказ|счёт/i,'🧾'], [/удал|отозвать|отмен|закрыть/i,'🗑️'], [/данные|приват/i,'🔐'],
    [/код/i,'🔢'], [/ссылк/i,'🔗'], [/статистик|воронк|кампан|источник|активност|причин/i,'📊'], [/время|часовой|часов/i,'🕒'],
    [/отправ|повтор/i,'📨'], [/создать|добавить/i,'➕'], [/сохранить/i,'💾'], [/поиск|провер/i,'🔍'], [/включить|выключить/i,'🔘'],
    [/открыть|перейти|продолж/i,'▶️'], [/пропустить|оставить/i,'⏭️'], [/админ|работу|доставк/i,'🛠️'],
  ];
  const icon = rules.find(([pattern]) => pattern.test(text))?.[1] ?? '📌';
  return icon + ' ' + text;
}

export function button(text, action, style) {
  if (Buffer.byteLength(action) > 64) throw new Error("Слишком длинный идентификатор кнопки курса");
  return { text: buttonLabel(text, action), callback_data: action, ...(style && { style }) };
}

export function screen(text, ...rows) {
  return { text, reply_markup: { inline_keyboard: rows.filter((row) => row?.length).map(row => row.map(item => ({ ...item, text: buttonLabel(item.text, item.callback_data) }))) } };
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
