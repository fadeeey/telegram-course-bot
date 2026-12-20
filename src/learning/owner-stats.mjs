import { button, money, screen } from './ui.mjs';

const labels = {
  standard:'Обычный тариф', promotion:'Промокод', amd:'Тариф AMD Sports', manual_grant:'Ручная выдача',
  registration:'Регистрация', program_opened:'Открыли программу', free_video_opened:'Открыли бесплатное видео',
  free_video_confirmed:'Подтвердили просмотр бесплатного видео', offer_opened:'Открыли предложение', checkout:'Оформили заказ', payment:'Оплатили заказ',
  block_complete:'Завершение блока (прежнее событие)', block_completed:'Завершение блока', homework_status:'Изменение статуса задания', habit_check:'Отметка привычки',
  price:'Высокая стоимость', info:'Недостаточно информации', fit:'Не уверен, что курс подходит', later:'Куплю позже', payment_reason:'Проблемы с оплатой', other:'Другая причина',
};
const safe = value => String(value ?? 'Не указан').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 100);
const label = value => labels[value] ?? 'Другое';
const sources = {amd:'AMD Sports',direct:'Прямой вход',telegram:'Telegram',site:'Сайт'};
const sourceLabel = value => value == null ? 'Не указан' : sources[value] ?? safe(value);
const campaignLabel = value => value == null ? 'Без кампании' : value === 'owner' ? 'Промокоды владельца' : safe(value);
const back = button('← В панель', 'owner:home');
const toStats = button('← К статистике', 'owner:stats');
const sections = {campaign:'Кампании', funnel:'Воронка', source:'Источники', activity:'Активность', reasons:'Причины отказа'};
function boldScreen(title, body, rows, highlight) {
  const text = title + '\n\n' + body;
  const entities = [{type:'bold',offset:0,length:title.length}];
  if (highlight) { const offset=text.indexOf(highlight,title.length); if(offset>=0) entities.push({type:'bold',offset,length:highlight.length}); }
  return {...screen(text,...rows),entities};
}
export function ownerStats(store, audience, action) {
  const report=audience.summary();
  if(action==='owner:stats') {
    const paid=store.one("SELECT count(*) n,COALESCE(sum(amount),0) revenue FROM orders WHERE status='paid'");
    const free=store.one("SELECT COALESCE(sum(category='manual_grant'),0) manual, COALESCE(sum(category='promotion'),0) promo FROM orders WHERE status='granted'");
    const amount=money(paid.revenue);
    return boldScreen('📊 Статистика за всё время',`Оплаченные заказы: ${paid.n}\nВыручка: ${amount}\n\nАктивные бесплатные выдачи:\nРучные: ${free.manual}\nПо промокоду: ${free.promo}\n\nБесплатные выдачи в выручку не входят.`,[
      [button('Кампании','owner:stats:campaign:0'),button('Воронка','owner:stats:funnel:0')],
      [button('Источники','owner:stats:source:0'),button('Активность','owner:stats:activity:0')],
      [button('Причины отказа','owner:stats:reasons:0')],[back]],amount);
  }
  const match=/^owner:stats:(campaign|funnel|source|activity|reasons):(\d{1,6})$/.exec(action);
  if(!match) return;
  const [,section,pageText]=match, page=Number(pageText), size=6;
  const titles=new Map((store.config.lessons ?? []).map(x=>[x.id,x.title]));
  const data={
    campaign:report.byCampaign.map(x=>`${label(x.category)} · ${campaignLabel(x.campaign)}\nЗаказов: ${x.invoices} · оплачено: ${x.paid??0} · ${money(x.revenue??0)}`),
    funnel:report.funnel.slice().sort((a,b)=>['registration','program_opened','free_video_opened','free_video_confirmed','offer_opened','checkout','payment'].indexOf(a.type)-['registration','program_opened','free_video_opened','free_video_confirmed','offer_opened','checkout','payment'].indexOf(b.type)).map(x=>`${label(x.type)}: ${x.n}`),
    source:report.bySource.map(x=>`${x.source_name ?? sourceLabel(x.source)}\nАккаунтов: ${x.reached} · оплаченных заказов: ${x.paid??0}`),
    activity:report.engagement.map(x=>`${safe(titles.get(x.block) ?? x.block ?? 'Общее')} · ${label(x.type)}: ${x.n}`),
    reasons:report.skipped.map(x=>`${x.reason==='payment'?'Проблемы с оплатой':label(x.reason)}: ${x.n}`),
  }[section];
  const intro={funnel:'Уникальные аккаунты по историческим событиям каждого шага; один аккаунт может попасть в несколько шагов.',source:'Аккаунты и оплаченные заказы считаются отдельно.',activity:'Количество событий, не уникальных аккаунтов.',campaign:'Все заказы по категории и кампании; выручка только по оплаченным.',reasons:'Последняя указанная причина для каждого аккаунта.'}[section];
  const visible=data.slice(page*size,(page+1)*size), nav=[];
  if(page>0)nav.push(button('← Назад',`owner:stats:${section}:${page-1}`));
  if((page+1)*size<data.length)nav.push(button('Далее →',`owner:stats:${section}:${page+1}`));
  return boldScreen(sections[section],intro+'\n\n'+(visible.join('\n\n') || 'На этой странице данных нет.'),[nav,[toStats],[back]]);
}
