import { randomBytes, randomUUID } from 'node:crypto';
import { button, migrate, requireThat, screen, money } from './ui.mjs';
import { previewNotifications } from './reminders.mjs';

export function createOwner(store, { ownerIds = new Set(), grants, audience } = {}) {
  migrate(store, 'owner-audit-1', `CREATE TABLE learning_owner_audit(id TEXT PRIMARY KEY, actor_id INTEGER NOT NULL, operation TEXT NOT NULL, target TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;`);
  const back = button('⬅️ Панель','owner:home');
  const validId = text => /^\d{1,15}$/.test(text ?? '') && Number.isSafeInteger(Number(text)) && Number(text)>0;
  const audit = (id,operation,target) => store.run('INSERT INTO learning_owner_audit VALUES(?,?,?,?,?)',randomUUID(),id,operation,String(target),store.now());
  const home = () => screen('🔒 Панель владельца',[button('➕ Выдать доступ','owner:grant'),button('➖ Отозвать доступ','owner:revoke')],[button('🎟 Промокоды','owner:promos'),button('📊 Статистика','owner:stats')],[button('🔔 Примеры уведомлений','owner:previews')]);
  const previewSamples = () => {
    const buttons = {
      'grant-open':['Открыть курс'], payment:['Открыть курс','📅 Настроить тренировки'],
      'payment-invoice':['Перейти к оплате','Статус счёта'], 'payment-receipt':['Открыть чек'],
      reply:['Открыть обращение'], 'training-setup':['Настроить тренировки'], marketing:['Открыть настройки'],
      training:['На главную'], 'training-after':['На главную'], homework:['На главную'], checkin:['На главную'],
      habit:['Открыть привычки'], 'block-open':['Открыть блок'], 'parent-progress':['Открыть прогресс'], 'parent-report':['Открыть прогресс'],
    };
    return [
      {kind:'grant-open',text:'🎉 Доступ к курсу открыт.'}, {kind:'payment',text:'Доступ к курсу открыт'},
      {kind:'payment-invoice',text:'Счёт готов. После оплаты бот откроет курс.'}, {kind:'payment-receipt',text:'Чек об оплате готов.'},
      {kind:'reply',text:'Поддержка ответила'}, {kind:'training-setup',text:'Если хотите, добавьте расписание тренировок в настройках курса.'},
      {kind:'marketing',text:'Если хотите вернуться к курсу, бесплатный урок и программа ждут в боте. Вопросы можно задать в разделе помощи.'},
      {kind:'training-after',text:'Как прошла тренировка? Если успел попробовать практику, можешь отметить это в задании.'},
      {kind:'parent-progress',text:'Открыт новый блок.\nСпортсмен завершил блок.'},
      {kind:'parent-report',text:'Еженедельный отчёт: завершено блоков 2 из 6.\nСпортсмен не проявлял активности 7 дней.'},
      ...previewNotifications(),
    ].map(sample=>({...sample,buttons:buttons[sample.kind] ?? ['Открыть прогресс']}));
  };
  function handle({id,action,input,form,begin,clear,context={}}) {
    const relevant=action==='admin'||action.startsWith('owner:')||(action==='input'&&form?.kind?.startsWith('owner-'));
    if(!relevant)return;
    requireThat(context.chatType==='private' && (!context.chat || (context.chat.type==='private' && context.chat.id===id)) && ownerIds.has(id),'Раздел доступен только владельцу в личном чате.');
    if(action==='admin'||action==='owner:home'){clear();return home();}
    if(action==='owner:noop')return screen('Это пример кнопки. Действия не выполняются.',[button('🔔 К примерам','owner:previews')],[back]);
    if(action==='owner:previews')return screen('🔔 Примеры уведомлений\nТексты показаны только вам. Кнопки в примерах не выполняют действий.',...previewSamples().map(({kind})=>[button(kind,'owner:preview:'+kind)]),[back]);
    if(action.startsWith('owner:preview:')){const sample=previewSamples().find(x=>x.kind===action.slice(14));requireThat(sample,'Пример не найден.');return screen('🔎 Пример: '+sample.kind+'\n\n'+sample.text,sample.buttons.map(label=>button(label+' (пример)','owner:noop')),[button('⬅️ К примерам','owner:previews')],[back]);}
    if(action==='owner:stats'){
      const report=audience.summary(), totals=store.one("SELECT count(*) n,COALESCE(sum(amount),0) revenue FROM orders WHERE status='paid'");
      const lines=report.byCampaign.slice(0,20).map(x=>`${x.category} · ${x.campaign ?? 'без кампании'}: оплачено ${x.paid??0}, ${money(x.revenue??0)}`);
      return screen(`📊 Статистика\nОплачено заказов: ${totals.n}\nВыручка: ${money(totals.revenue)}\nРучные и бесплатные выдачи не входят в выручку.\n\nПо кампаниям:\n`+lines.join('\n')+'\n\nВоронка:\n'+report.funnel.map(x=>`${x.type}: ${x.n}`).join('\n')+'\n\nИсточники:\n'+report.bySource.slice(0,20).map(x=>`${x.source??'не указан'}: ${x.reached}, оплачено ${x.paid??0}`).join('\n')+'\n\nАктивность:\n'+report.engagement.slice(0,20).map(x=>`${x.block??'—'} · ${x.type}: ${x.n}`).join('\n')+'\n\nПричины отказа:\n'+report.skipped.map(x=>`${x.reason}: ${x.n}`).join('\n'),[back]);
    }
    if(action==='owner:grant'||action==='owner:revoke'){begin(action==='owner:grant'?'owner-grant-id':'owner-revoke-id');return screen('Введите числовой Telegram ID получателя.',[back]);}
    if(action==='owner:promo-create'){begin('owner-promo-scope');return screen('Для кого промокод?',[button('👤 Персональный','owner:scope:personal'),button('👥 Общий','owner:scope:group')],[back]);}
    if(action.startsWith('owner:scope:')){requireThat(form?.kind==='owner-promo-scope','Экран устарел.');const scope=action.slice(12);requireThat(['personal','group'].includes(scope),'Неизвестный вариант.');begin(scope==='personal'?'owner-promo-id':'owner-promo-percent',{scope});return screen(scope==='personal'?'Введите Telegram ID покупателя.':'Введите скидку в процентах: целое число от 1 до 100.',[back]);}
    if(action.startsWith('owner:role:')){requireThat(form?.kind==='owner-grant-role','Экран устарел.');const role=action.slice(11);requireThat(['parent','athlete'].includes(role),'Неизвестная роль.');const token=randomBytes(12).toString('hex');begin('owner-confirm',{op:'grant',target:form.target,role,token});return screen(`Выдать доступ аккаунту ${form.target}? Роль: ${role==='parent'?'родитель':'спортсмен'}.`,[button('✅ Подтвердить','owner:confirm:'+token)],[back]);}
    if(action==='owner:promos'||/^owner:promos:\d+$/.test(action)){
      clear();const page=Number(action.split(':')[2]??0),rows=store.all('SELECT id,campaign,kind,use_limit,expires_at,buyer_id,percent,revoked FROM promo_codes ORDER BY rowid DESC LIMIT 8 OFFSET ?',page*8);
      return screen('🎟 Промокоды\nКоды показываются только при создании.',[button('➕ Создать','owner:promo-create')],...rows.map(p=>[button(`${p.revoked?'⛔':'🎟'} ${p.id.slice(0,8)} · ${p.percent===null?'АМД':p.percent+'%'} · лимит ${p.use_limit}`, 'owner:promo:'+p.id)]),page>0&&[button('⬅️ Раньше','owner:promos:'+(page-1))],rows.length===8&&[button('Далее ➡️','owner:promos:'+(page+1))],[back]);
    }
    if(action.startsWith('owner:promo:')) { const p=store.one('SELECT * FROM promo_codes WHERE id=?',action.slice(12));requireThat(p,'Промокод не найден.');const expires=p.expires_at===null?'без срока':new Date(p.expires_at).toISOString().slice(0,10)+' UTC';return screen(`🎟 ${p.id.slice(0,8)}\nСкидка: ${p.percent===null?'АМД':p.percent+'%'}\nПолучатель: ${p.buyer_id??'все'}\nЛимит: ${p.use_limit}\nДо: ${expires}\nСтатус: ${p.revoked?'отозван':'действует'}`,!p.revoked&&[button('🚫 Отозвать','owner:promo-revoke:'+p.id)],[button('⬅️ К списку','owner:promos')],[back]); }
    if(action.startsWith('owner:promo-revoke:')){const target=action.slice(19),p=store.one('SELECT * FROM promo_codes WHERE id=? AND revoked=0',target);requireThat(p,'Промокод уже недоступен.');const token=randomBytes(12).toString('hex');begin('owner-confirm',{op:'promo-revoke',target,token});return screen('Отозвать промокод '+p.id.slice(0,8)+'?',[button('🚫 Подтвердить отзыв','owner:confirm:'+token)],[back]);}
    if(action.startsWith('owner:confirm:')){
      requireThat(form?.kind==='owner-confirm'&&form.token===action.slice(14),'Подтверждение устарело.');
      if(form.op==='grant'){try { grants.grant(id,form.target,form.role); } catch { requireThat(false,'Не удалось выдать доступ. Проверьте ID и текущий доступ.'); }audit(id,'grant',form.target);clear();return screen('✅ Доступ выдан.',[back]);}
      if(form.op==='revoke'){try { grants.revoke(id,form.target); } catch { requireThat(false,'Активная ручная выдача не найдена.'); }audit(id,'revoke',form.target);clear();return screen('✅ Ручной доступ отозван.',[back]);}
      if(form.op==='promo-revoke'){requireThat(store.one('SELECT 1 FROM promo_codes WHERE id=? AND revoked=0',form.target),'Промокод уже отозван.');store.revokePromo(form.target);audit(id,'promo-revoke',form.target);clear();return screen('✅ Промокод отозван.',[back]);}
      if(form.op==='promo-create'){
        const code='KURS-'+randomBytes(10).toString('hex').toUpperCase(), promoId=store.createPromo({code,campaign:'owner',percent:form.percent,buyerId:form.buyerId??null,kind:form.limit===1?'single':'group',limit:form.limit,expiresAt:form.expiresAt});
        audit(id,'promo-create',promoId);clear();return screen('✅ Промокод создан. Сохраните его: повторно показать код нельзя.\n\n'+code,[button('🎟 К списку','owner:promos')],[back]);
      }
      requireThat(false,'Подтверждение устарело.');
    }
    if(action==='input'&&form?.kind?.startsWith('owner-')){
      const value=typeof input==='string'?input.trim():'';
      if(['owner-grant-id','owner-revoke-id','owner-promo-id'].includes(form.kind)){
        requireThat(validId(value),'Введите корректный числовой Telegram ID.');const target=Number(value);
        if(form.kind==='owner-grant-id'){begin('owner-grant-role',{target});return screen('Выберите роль получателя.',[button('🏃 Спортсмен','owner:role:athlete'),button('👤 Родитель','owner:role:parent')],[back]);}
        if(form.kind==='owner-promo-id'){begin('owner-promo-percent',{scope:'personal',buyerId:target});return screen('Введите скидку: целое число от 1 до 100%.',[back]);}
        const token=randomBytes(12).toString('hex');begin('owner-confirm',{op:'revoke',target,token});return screen(`Отозвать ручную выдачу аккаунту ${target}? Реальные покупки не затрагиваются.`,[button('🚫 Подтвердить отзыв','owner:confirm:'+token)],[back]);
      }
      if(form.kind==='owner-promo-percent'){requireThat(/^\d{1,3}$/.test(value)&&Number(value)>=1&&Number(value)<=100,'Введите целый процент от 1 до 100.');begin('owner-promo-limit',{scope:form.scope,buyerId:form.buyerId,percent:Number(value)});return screen('Введите лимит применений: целое число от 1 до 10000.',[back]);}
      if(form.kind==='owner-promo-limit'){requireThat(/^\d{1,5}$/.test(value)&&Number(value)>=1&&Number(value)<=10000,'Введите лимит от 1 до 10000.');begin('owner-promo-days',{scope:form.scope,buyerId:form.buyerId,percent:form.percent,limit:Number(value)});return screen('Введите срок действия в днях: от 1 до 3650.',[back]);}
      if(form.kind==='owner-promo-days'){requireThat(/^\d{1,4}$/.test(value)&&Number(value)>=1&&Number(value)<=3650,'Введите срок от 1 до 3650 дней.');const expiresAt=store.now()+Number(value)*86400000,token=randomBytes(12).toString('hex');begin('owner-confirm',{op:'promo-create',buyerId:form.buyerId,percent:form.percent,limit:form.limit,expiresAt,token});return screen(`Создать промокод: скидка ${form.percent}%, получатель ${form.buyerId??'все'}, лимит ${form.limit}, срок ${value} дн.?`,[button('✅ Создать','owner:confirm:'+token)],[back]);}
      return screen('Сначала выберите действие в панели.',[back]);
    }
    return screen('Экран устарел. Откройте панель заново.',[back]);
  }
  return {handle};
}
