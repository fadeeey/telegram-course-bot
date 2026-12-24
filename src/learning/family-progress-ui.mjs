import {button, help, menu, screen} from './ui.mjs';

export const parentDeclaration = 'Приглашая спортсмена, вы заявляете, что вы его родитель или иной законный представитель.';
export const linkedSummary = role => (role === 'parent'
  ? 'Родитель подключён. Ему доступна библиотека всех шести блоков.'
  : 'Спортсмен подключён. Ему доступны занятия, вам — библиотека всех шести блоков.') +
  '\n\nСводка и уведомления о прогрессе закрыты. Спортсмен может отдельно разрешить их в настройках семейного доступа.';

const back = button('Назад','family');
const closed = 'Сводка и уведомления о прогрессе закрыты.';
const expired = () => screen('Настройки семейного доступа изменились. Откройте их заново.',[button('Настройки','settings')],[menu]);
const choice = (text, action) => [{text,callback_data:action}];

export function familyProgressUI({id,action,context,sharing,legalDocuments,tested,origin}) {
  const opening = action==='family' || action==='family:purchase';
  const state=sharing.state(id);
  if (!state) return opening ? undefined : expired();
  const athlete=state.athleteId===id;
  const privateActor=context?.chatType==='private' && context.chat?.type==='private' &&
    context.chat.id===id && context.user?.id===id && !context.user.is_bot;
  if (athlete && !privateActor) return expired();
  const allowUI=!legalDocuments?.draft || tested;
  const controls=[button('Назад',origin),menu];
  const parent='Родитель · Telegram ID: '+state.parentId;
  if (opening) {
    if (!athlete) return screen('Вы подключены как родитель. Вам доступна библиотека всех шести блоков.\n\n'+
      (state.allowed?'Спортсмен разрешил вам смотреть сводку и получать уведомления о прогрессе.':closed),controls);
    const status=state.allowed?'Вы разрешили этому родителю смотреть сводку и получать уведомления о прогрессе.':
      closed+(state.age==='under14'?' До 14 лет поделиться ими нельзя. Если возраст указан неверно, обратитесь в поддержку.':
        state.canGrant && allowUI?' Поделиться ими можно по желанию с 14 лет.':' Разрешение сейчас недоступно.');
    return screen('Семейный доступ\n'+parent+'\n\n'+status,
      state.granted && choice('Отозвать разрешение','progress:revoke:'+state.revision),
      !state.allowed && state.canGrant && allowUI && choice('📊 Поделиться сводкой','progress:open'),
      state.age==='under14' && [help],controls);
  }
  if (!athlete) return expired();
  if (action==='progress:open' && state.canGrant && !state.allowed && allowUI) {
    return screen('Сводка и уведомления о прогрессе\n\nРодитель · Telegram ID '+state.parentId+
      '\n\nРодитель сможет видеть ваш прогресс, пройденные блоки, статусы заданий, дату открытия следующего блока и получать уведомления.'+
      '\n\nНажимая «Разрешить», вы подтверждаете, что вам исполнилось 14 лет и вы добровольно разрешаете передачу этих сведений.'+
      '\n\nРазрешение можно отозвать в любой момент. Отказ не влияет на доступ к курсу.',
      choice('✅ Разрешить','progress:allow:'+state.revision),
      choice('🔒 Отказаться','progress:decline:'+state.revision),
      [{text:'📄 Прочитать согласие',url:'https://www.sosnina27.ru/consent/'}],[back]);
  }
  if (action==='progress:document' && state.canGrant && allowUI) {
    const bundle=legalDocuments?.();
    if (!bundle || (bundle.status!=='approved' && !(tested && bundle.status==='draft'))) return expired();
    return {legalFiles:[{title:'Согласие на обработку персональных данных',text:bundle.documents.consent}]};
  }
  const match=/^progress:(allow|decline|revoke):([a-f0-9]{24})$/.exec(action);
  if (!match || match[2]!==state.revision || (match[1]==='revoke' ? !state.granted :
      !allowUI || !state.canGrant || state.allowed)) return expired();
  const result=sharing.decide(id,match[2],match[1]==='allow'?'allow14plus':match[1]);
  if (result.allowed) return screen(parent+'\n\nСводка и уведомления о прогрессе разрешены. Отозвать разрешение можно в настройках семейного доступа.',
    choice('Отозвать разрешение','progress:revoke:'+result.revision),[back]);
  const outcome = match[1]==='revoke'?'Разрешение отозвано. ':'';
  return screen(outcome+closed+' Семейная связь и доступ к материалам сохранены.',[back],[menu]);
}
