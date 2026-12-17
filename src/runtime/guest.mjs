import { learningLessons } from '../learning/config.mjs';
import { button, screen } from '../learning/ui.mjs';

export function privateUpdateFor(update, id) {
  const m = update?.message, q = update?.callback_query;
  if (Boolean(m) === Boolean(q)) return false;
  const sender = m?.from ?? q?.from, chat = m?.chat ?? q?.message?.chat;
  return chat?.type === 'private' && chat.id === id && sender?.id === id && sender.is_bot !== true &&
    (!q || (typeof q.id === 'string' && q.id.length > 0 && Number.isSafeInteger(q.message?.message_id) && q.message.message_id > 0));
}

export function guestFlow(media) {
  return (_id, action, input) => {
    if (action === 'start' && !input) return screen('⛷️ «Психология в горных лыжах»', [button('Смотреть бесплатный урок', 'demo')], [button('Программа', 'about')]);
    if (action === 'about' || action === 'course') return screen('Программа «Психология в горных лыжах»\n\n' + learningLessons.map(lesson => lesson.title + ' · ' + lesson.topic + '\n' + (lesson.description || lesson.summary)).join('\n\n'), [button('Смотреть бесплатный урок', 'demo:about')], [button('Назад', 'start')]);
    if (action === 'demo' || action === 'demo:about') {
      const lesson = learningLessons[0], rows = [[button('Я посмотрел', 'demo_done')], [button('Назад', action === 'demo:about' ? 'about' : 'start')]];
      if (!media.has(lesson.clip)) return screen('Бесплатное видео временно недоступно.', ...rows);
      return { ...screen('🎬 Бесплатный урок · ' + lesson.title + ' · ' + lesson.topic + '\n\n' + lesson.summary, ...rows), clip: lesson.clip };
    }
    if (action === 'demo_done') return screen('Попробуй выбрать одну задачу на ближайшую тренировку. Например, перед заездом вспомнить один ориентир от тренера. В следующем блоке поговорим о волнении перед стартом.', [button('Программа', 'about')], [button('Назад', 'demo')], [button('🏠 На главную', 'start')]);
  };
}

export function guestOutbound(call, id, callbackId) {
  return (method, params, timeout) => {
    if (method === 'answerCallbackQuery') {
      if (!callbackId || params?.callback_query_id !== callbackId) throw Error('Недопустимый ответ гостю.');
    } else {
      const allowed = ['sendMessage', 'editMessageText', 'editMessageMedia', 'editMessageCaption', 'editMessageReplyMarkup', 'deleteMessage', 'sendVideo', 'sendDocument'];
      const recipient = params instanceof FormData ? params.get('chat_id') : params?.chat_id;
      if (!allowed.includes(method) || String(recipient) !== String(id)) throw Error('Недопустимый запрос гостя.');
    }
    return call(method, params, timeout);
  };
}
