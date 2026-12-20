import { randomBytes } from 'node:crypto';
import { button, money, requireThat, screen } from './ui.mjs';

const root = 'owner:traffic';
const link = (label, action) => button(label, action ? root + ':' + action : root);
const back = [link('Назад')];
const create = [link('➕ Создать ссылку', 'new')];
const periods = { 1: 'Сегодня', 7: '7 дней', 30: '30 дней', all: 'Всё время' };
const legacy = { direct: 'Прямые входы', amd: 'AMD Sports', site: 'Сайт', telegram: 'Telegram' };
const day = 86400000;
const moscow = 3 * 3600000;
const date = time => new Date(time + moscow).toISOString().slice(0, 10).split('-').reverse().join('.');
const pageSize = 6;
const copy = url => [{ text: '📋 Скопировать ссылку', copy_text: { text: url } }];
const filters = path => Object.entries(periods).map(([key, title]) => link(title, path + ':' + key));
const nav = (path, page, more) => [
  ...(page ? [link('← Раньше', path + ':' + (page - 1))] : []),
  ...(more ? [link('Далее →', path + ':' + (page + 1))] : []),
];

// Aggregate each stream once per account so repeated views cannot multiply payment amounts.
function report(store, period, source) {
  const since = period === 'all' ? 0 : Math.floor((store.now() + moscow) / day) * day - moscow - (Number(period) - 1) * day;
  const provider = store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_provider_invoices'");
  return store.all(`WITH lessons AS (
    SELECT account_id, max(type='free_video_opened') opened, max(type='free_video_confirmed') completed
    FROM events WHERE type IN ('free_video_opened','free_video_confirmed') GROUP BY account_id
  ), sales AS (
    SELECT o.buyer_id, max(${provider ? 'i.invoice IS NOT NULL' : 'o.amount>0'}) invoiced,
      max(o.status IN ('paid','refunded')) paid, sum(o.status='refunded') refunds,
      sum(CASE WHEN o.status IN ('paid','refunded') THEN o.amount ELSE 0 END) gross,
      sum(CASE WHEN o.status='refunded' THEN o.amount ELSE 0 END) returned
    FROM orders o ${provider ? 'LEFT JOIN learning_provider_invoices i ON i.order_id=o.id' : ''}
    WHERE o.amount>0 GROUP BY o.buyer_id
  )
  SELECT a.source, count(*) users, total(l.opened) opened, total(l.completed) completed,
    total(s.invoiced) invoiced, total(s.paid) paid, total(s.refunds) refunds,
    total(s.gross) gross, total(s.returned) returned
  FROM accounts a LEFT JOIN lessons l ON l.account_id=a.id LEFT JOIN sales s ON s.buyer_id=a.id
  WHERE a.deleted_at IS NULL AND a.first_seen>=? AND (? IS NULL OR a.source=?)
  GROUP BY a.source`, since, source, source);
}

function metrics(row) {
  const { users = 0, opened = 0, completed = 0, invoiced = 0, paid = 0, refunds = 0, gross = 0, returned = 0 } = row ?? {};
  const conversion = users ? Number((paid * 100 / users).toFixed(2)).toLocaleString('ru-RU') : 0;
  return `Новые пользователи: ${users}
Начали бесплатный урок: ${opened}
Завершили бесплатный урок: ${completed}
Создали счёт: ${invoiced}
Оплатили курс: ${paid}
Возвратов: ${refunds}

Сумма оплат: ${money(gross)}
Сумма возвратов: ${money(returned)}
После возвратов: ${money(gross - returned)}
Конверсия в оплату: ${conversion}%`;
}

export function traffic(store, { id, action, input, form, begin, clear, audit, username }) {
  const url = key => {
    requireThat(/^[a-z0-9_]{5,32}$/i.test(username ?? ''), 'Не удалось определить имя бота.');
    return 'https://t.me/' + username + '?start=src_' + key;
  };
  const lookup = key => {
    const row = store.one('SELECT * FROM learning_sources WHERE id=?', key);
    requireThat(row, 'Источник не найден.');
    return row;
  };
  const card = (row, period = 'all') => {
    const address = url(row.id);
    const stats = report(store, period, row.id)[0];
    return screen(`🔗 ${row.name}${row.archived_at == null ? '' : ' · В архиве'}\n${address}\nДата создания: ${date(row.created_at)}\n\nРегистрация: ${periods[period]} (МСК)\n${metrics(stats)}`,
      filters('card:' + row.id), copy(address), [link('✏️ Изменить название', 'rename:' + row.id)],
      row.archived_at == null && [link('📦 Архивировать', 'archive:' + row.id)],
      [link('⬅️ К списку', row.archived_at == null ? 'list' : 'saved')], back);
  };
  if (action === 'input') {
    const name = typeof input === 'string' ? input.trim() : '';
    requireThat(name && name.length <= 80 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name), 'Введите название в одну строку до 80 символов.');
    if (form.key) {
      lookup(form.key);
      store.run('UPDATE learning_sources SET name=? WHERE id=?', name, form.key);
      audit(id, 'source-rename', form.key);
      clear();
      return card(lookup(form.key));
    }
    const key = randomBytes(16).toString('hex');
    const address = url(key);
    store.run('INSERT INTO learning_sources(id,name,created_at) VALUES(?,?,?)', key, name, store.now());
    audit(id, 'source-create', key);
    clear();
    return screen(`✅ Ссылка создана\n\nИсточник: ${name}\nСсылка: ${address}\n\nСсылку можно использовать неограниченное количество раз.`,
      copy(address), [link('➕ Создать ещё', 'new')], back);
  }
  clear();
  if (action === root) return screen('🔗 Источники трафика\n\nСоздавайте персональные ссылки для рекламных площадок, партнёров и социальных сетей. Каждая ссылка позволяет отслеживать количество привлечённых пользователей и покупок.\n\nСрок действия и количество переходов не ограничены.',
    create, [link('📋 Мои ссылки', 'list')], [link('📊 Общая статистика', 'stats:all')], [button('Назад', 'owner:home')]);
  const path = action.slice(root.length + 1);
  if (path === 'new') {
    begin('owner-source');
    return screen('Название источника\n\nВведите название источника, например «Telegram-канал AMD Sports» или «Реклама ВКонтакте».\n\nНазвание видно только администраторам.', back);
  }
  const list = /^(list|saved)(?::(\d{1,6}))?$/.exec(path);
  if (list) {
    const archived = list[1] === 'saved', page = Number(list[2] ?? 0);
    const rows = store.all('SELECT * FROM learning_sources WHERE (archived_at IS NOT NULL)=? ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?', Number(archived), pageSize + 1, page * pageSize);
    return screen((archived ? '📦 Архив' : '📋 Мои ссылки') + (rows.length ? '' : '\n\nЗдесь пока нет ссылок.'),
      ...rows.slice(0, pageSize).map(row => [link('🔗 ' + row.name, 'card:' + row.id)]),
      nav(list[1], page, rows.length > pageSize), archived ? [link('📋 Мои ссылки', 'list')] : [link('📦 Архив', 'saved')], create, back);
  }
  const stats = /^stats:(1|7|30|all)(?::(\d{1,6}))?$/.exec(path);
  if (stats) {
    const period = stats[1], page = Number(stats[2] ?? 0);
    const data = new Map(report(store, period, null).map(row => [row.source, row]));
    const rows = [{ id: 'direct', name: legacy.direct },
      ...store.all('SELECT * FROM learning_sources ORDER BY created_at DESC,rowid DESC')];
    const known = new Set(rows.map(row => row.id));
    for (const key of data.keys()) {
      if (!known.has(key)) rows.push({ id: key, name: Object.hasOwn(legacy, key) ? legacy[key] : key ?? 'Не указан' });
    }
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const totals = {};
    for (const row of data.values()) for (const [key, value] of Object.entries(row)) {
      if (key !== 'source') totals[key] = (totals[key] ?? 0) + value;
    }
    return screen(`📊 Общая статистика\nРегистрация: ${periods[period]} (МСК)\n\n${metrics(totals)}\n\n` +
      visible.map(row => `${row.name}${row.archived_at == null ? '' : ' · В архиве'}\n${metrics(data.get(row.id))}`).join('\n\n'),
      filters('stats'), nav('stats:' + period, page, rows.length > (page + 1) * pageSize), back);
  }
  const command = /^(card|rename|archive|confirm):([a-f0-9]{32})(?::(1|7|30|all))?$/.exec(path);
  requireThat(command, 'Экран устарел.');
  const [, op, key, period] = command;
  const row = lookup(key);
  if (op === 'card') return card(row, period);
  if (op === 'rename') {
    begin('owner-source', { key });
    return screen('Введите новое название источника «' + row.name + '». Ссылка останется прежней.', [link('Назад', 'card:' + key)]);
  }
  requireThat(row.archived_at == null, 'Ссылка уже в архиве.');
  if (op === 'archive') return screen('Перенести «' + row.name + '» в архив? Ссылка продолжит работать, статистика сохранится.',
    [link('📦 Подтвердить', 'confirm:' + key)], [link('Назад', 'card:' + key)]);
  store.run('UPDATE learning_sources SET archived_at=? WHERE id=?', store.now(), key);
  audit(id, 'source-archive', key);
  return screen('✅ Ссылка в архиве. Статистика сохранена.', [link('📦 Архив', 'saved')], back);
}
