import { purchaseReminderSeries } from "./purchase-reminders.mjs";
import { blockNotice, grantNotice, invoiceNotice, marketingNotice, parentNotice, paymentNotice,
  practiceNotice, receiptNotice, scheduleNotice } from './notification-content.mjs';
import { button, requireThat, screen } from './ui.mjs';

export function notificationPreview(action, config, { remindersEnabled, marketingEnabled }) {
  // Synthetic values only. Keep the delivery code independent of preview permissions and routing.
  const bot = 'CoursePreviewFixtureBot';
  const examples = [
    ['payment-invoice', '💳 Счёт готов к оплате', () => invoiceNotice({
      amount: config.standardPrice, buyer_role: 'athlete', order_id: 'sample', url: 'https://example.invalid/',
    })],
    ['payment', '✅ Оплата прошла · спортсмену', () => paymentNotice(bot, true)],
    ['payment-parent', '✅ Оплата прошла · родителю', () => paymentNotice(bot, false)],
    ['payment-receipt', '🧾 Чек об оплате', () => receiptNotice('https://example.invalid/')],
    ['grant-open', '🎁 Доступ без оплаты', () => grantNotice(bot, remindersEnabled)],
    ['training-setup', '📅 Предложение настроить расписание', () => scheduleNotice(bot)],
  ];
  for (const [index, lesson] of config.lessons.entries()) {
    if (index) examples.push(['block-' + index, '🎬 Открытие блока ' + (index + 1), () => blockNotice(bot, lesson)]);
  }
  if (remindersEnabled) {
    examples.push(
      ['training', '📅 Напоминание перед тренировкой', () => practiceNotice(bot, 'training', { phase: 'before' })],
      ['training-after', '💬 Вопрос после тренировки', () => practiceNotice(bot, 'training', { phase: 'after' })],
      ['homework', '📝 Напоминание о задании', () => practiceNotice(bot, 'homework')],
    );
    const practice = config.lessons.find(lesson => lesson.habit);
    if (practice) examples.push(['habit', '🌱 Напоминание о привычке', () => practiceNotice(bot, 'habit', { habit: practice.habit })]);
    for (const [event, title] of [
      ['open', 'открылся блок'], ['complete', 'блок завершён'], ['inactive', 'неделя без занятий'],
      ['weekly', 'отчёт за неделю'], ['course', 'курс завершён'],
    ]) examples.push(['parent-' + event, '👪 Родителю · ' + title, () => parentNotice(bot, [event], Math.min(2, config.lessons.length), config.lessons.length)]);
    if (marketingEnabled && purchaseReminderSeries) {
      if (config.marketingDays.length) examples.push(['marketing', '🔔 Приглашение вернуться к курсу', () => marketingNotice(bot, 0)]);
      if (config.marketingDays.length > 1) examples.push(['marketing-next', '🔔 Повторное напоминание о курсе', () => marketingNotice(bot, 1)]);
    }
  }
  if (action === 'owner:previews') {
    return screen('🔔 Примеры уведомлений\n\nВыберите уведомление. Пример придёт только вам. Кнопки в нём не выполняют действий.',
      ...examples.map(([key, title]) => [button(title, 'owner:preview:' + key)]), [button('⬅️ Панель', 'owner:home')]);
  }
  const example = examples.find(([key]) => action === 'owner:preview:' + key);
  requireThat(example, 'Пример недоступен. Откройте список уведомлений заново.');
  const { text, reply_markup } = example[2]();
  return {
    notificationPreview: true, persistent: true,
    text: '❗ ТЕСТ ❗\n\n' + text,
    reply_markup: { inline_keyboard: reply_markup.inline_keyboard.map(row => row.map(({ text, style, icon_custom_emoji_id }) => ({
      text, ...(style && { style }), ...(icon_custom_emoji_id && { icon_custom_emoji_id }), callback_data: 'owner:noop',
    }))) },
  };
}
