import { createHash } from 'node:crypto';
import { button, buttonLabel, screen } from './ui.mjs';
import { blockAnnouncement, invoiceText, paidText } from './notice-copy.mjs';

const url = (username, target) => 'https://t.me/' + username + '?start=go_' + target;
const link = (username, label, target) => username
  ? { inline_keyboard: [[{ text: buttonLabel(label), url: url(username, target) }]] } : undefined;

export function invoiceNotice(invoice, text = invoiceText(invoice.amount)) {
  return screen(text, [{ text: '💳 Перейти к оплате', url: invoice.url }],
    [button('Проверить оплату', 'provider-' + invoice.buyer_role + ':' + invoice.order_id)],
    [button('Назад', 'order-view:' + invoice.order_id)]);
}

export function receiptNotice(receiptUrl) {
  return { text: 'Чек об оплате готов.', reply_markup: { inline_keyboard: [[{ text: '🧾 Открыть чек', url: receiptUrl }]] } };
}

export function grantNotice(username, remindersEnabled) {
  return { text: '🎉 Доступ к курсу открыт.' + (remindersEnabled ? '\n\nУчебные уведомления включены по умолчанию. Их можно настроить или выключить в настройках.' : ''),
    reply_markup: link(username, '📚 Открыть курс', 'course') };
}

export function paymentNotice(username, canTrain, simulatedPayment = false) {
  const action = (text, target) => username ? { text, url: url(username, target) } : button(text, target);
  return screen(simulatedPayment ? 'Тестовая оплата: списания не было. Доступ к курсу открыт.' +
      (canTrain ? '\n\nЕсли хотите настроить позже, откройте «Настройки» → «Расписание тренировок».' : '') : paidText(canTrain),
    [action('📚 Открыть курс', 'course')], canTrain && [action('📅 Настроить тренировки', 'training')],
    [action('✨ Как получить максимум', 'course-tips')]);
}

export function blockNotice(username, lesson) {
  const target = /^[A-Za-z0-9_-]{1,55}$/.test(lesson.id) && !/^h_[a-f0-9]{32}$/.test(lesson.id)
    ? lesson.id : 'h_' + createHash('sha256').update(lesson.id).digest('hex').slice(0, 32);
  return { text: blockAnnouncement(lesson), reply_markup: link(username, '▶️ Открыть блок', 'block_' + target) };
}

export function scheduleNotice(username) {
  return { text: 'Если хотите, добавьте расписание тренировок в настройках курса.', reply_markup: link(username, 'Настроить тренировки', 'training') };
}

export function marketingNotice(username, index) {
  return { text: index === 0 ? 'Если хотите вернуться к курсу, бесплатный урок и программа ждут в боте. Вопросы можно задать в разделе помощи.'
    : 'Если курс пока не подошёл, можно поделиться причиной или задать вопрос нам. Напоминания отключаются в «Настройках».',
    reply_markup: link(username, 'Открыть настройки', 'settings') };
}

export function practiceNotice(username, kind, { phase, habit, name } = {}) {
  const text = kind === 'training'
    ? phase === 'before' ? 'На ближайшей тренировке можно попробовать практику из текущего блока. Она доступна на главной.'
      : 'Как прошла тренировка? Если успел попробовать практику, можешь отметить это в задании.'
    : kind === 'habit' ? 'Практика: ' + habit + '. Можно отметить её в разделе привычек.'
      : 'Как продвигается задание? Можно открыть его и выбрать посильный следующий шаг.';
  return { text: name ? name + ', ' + text[0].toLowerCase() + text.slice(1) : text,
    reply_markup: kind === 'habit' ? link(username, 'Открыть привычки', 'habits') : link(username, 'На главную', 'course') };
}

export function parentNotice(username, items, completed, total) {
  const lines = {
    open: 'Открыт новый блок.', complete: 'Спортсмен завершил блок.',
    inactive: 'Спортсмен не проявлял активности 7 дней.',
    weekly: 'Еженедельный отчёт: завершено блоков ' + completed + ' из ' + total + '.',
    course: 'Спортсмен завершил курс.',
  };
  return { text: items.map(item => lines[item]).join('\n'), reply_markup: link(username, '📊 Открыть прогресс', 'course') };
}
