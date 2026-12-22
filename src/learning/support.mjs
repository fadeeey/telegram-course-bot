import { randomUUID } from 'node:crypto';
import { button, help, menu, migrate, requireThat, screen } from './ui.mjs';
import { legalScreen } from './legal.mjs';
const categories={general:'Обращение в поддержку',psychology:'Вопрос психологу',difficulty:'Сложности с прохождением',technical:'Технический вопрос',organization:'Организационный вопрос',feedback:'Отзыв'};
export function createSupport(store,{family,outbox,adminIds=new Set(),ownerIds=new Set(),draftProvider,homeworkView,legalDocuments}={}){
  const {one,all,run,tx,now}=store;
  migrate(store,'support-1',`
    CREATE TABLE support_roles(account_id INTEGER NOT NULL,role TEXT NOT NULL,PRIMARY KEY(account_id,role)) STRICT;
    CREATE TABLE support_tickets(id TEXT PRIMARY KEY,author_id INTEGER NOT NULL REFERENCES accounts(id),category TEXT NOT NULL,status TEXT NOT NULL,assigned_id INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE ticket_messages(id TEXT PRIMARY KEY,ticket_id TEXT NOT NULL REFERENCES support_tickets(id),author_id INTEGER NOT NULL,text TEXT NOT NULL,created_at INTEGER NOT NULL,direction TEXT NOT NULL) STRICT;
    CREATE TABLE support_drafts(id TEXT PRIMARY KEY,ticket_id TEXT NOT NULL REFERENCES support_tickets(id),admin_id INTEGER NOT NULL,text TEXT NOT NULL,created_at INTEGER NOT NULL,sent_message_id TEXT) STRICT;
    CREATE TABLE support_audit(id TEXT PRIMARY KEY,actor_id INTEGER NOT NULL,operation TEXT NOT NULL,target_id TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE deletion_requests(id TEXT PRIMARY KEY,account_id INTEGER NOT NULL REFERENCES accounts(id),status TEXT NOT NULL,created_at INTEGER NOT NULL,resolved_at INTEGER) STRICT;
    CREATE UNIQUE INDEX deletion_active ON deletion_requests(account_id) WHERE status='requested';
  `);
  const authorized=(id,role='support')=>adminIds.has(id)||(role==='support'&&ownerIds.has(id))||Boolean(one('SELECT 1 FROM support_roles WHERE account_id=? AND role=?',id,role));
  const openCount = id => one("SELECT count(*) n FROM support_tickets WHERE status='open' AND author_id<>? AND (category<>'psychology' OR ?)", id, Number(authorized(id,'psychology'))).n;
  const states = {open:'Новое', assigned:'В работе', answered:'Есть ответ', closed:'Закрыто'};
  const deliveryStates = {pending:'в очереди', leased:'отправляется', undeliverable:'не доставлено', sent:'отправлено', cancelled:'отменено', uncertain:'нужна сверка', failed:'ошибка'};
  const roleFor=t=>t.category==='psychology'?'psychology':'support';
  const admin=(id,role='support')=>requireThat(authorized(id,role),'Этот раздел доступен уполномоченному сотруднику.');
  const textValue=text=>{requireThat(typeof text==='string'&&text.trim().length>0&&text.length<=3500,'Введите сообщение длиной от 1 до 3500 символов.');return text.trim();};
  const audit=(id,op,target)=>run('INSERT INTO support_audit VALUES(?,?,?,?,?)',randomUUID(),id,op,target,now());
  function ticket(id,tid){const t=one('SELECT * FROM support_tickets WHERE id=?',tid);requireThat(t,'Обращение не найдено.');requireThat(t.author_id===id||authorized(id,roleFor(t)),'Нет доступа к этому обращению.');return {...t,messages:all('SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY created_at,rowid',tid)};}
  function create(id,category,text){return tx(()=>{requireThat(store.account(id),'Сначала откройте бот.');requireThat(['general','technical','organization','difficulty'].includes(category),'Обратитесь в поддержку через актуальное меню.');const content=textValue(text),tid=randomUUID();run('INSERT INTO support_tickets VALUES(?,?,?,?,?,?,?)',tid,id,category,'open',null,now(),now());run('INSERT INTO ticket_messages VALUES(?,?,?,?,?,?)',randomUUID(),tid,id,content,now(),'inbound');audit(id,'created',tid);store.event('support_created',id,{ticket_id:tid,category});return ticket(id,tid);});}
  function followup(id,tid,text){return tx(()=>{const t=ticket(id,tid);requireThat(t.author_id===id,'Продолжить переписку может автор.');run('INSERT INTO ticket_messages VALUES(?,?,?,?,?,?)',randomUUID(),tid,id,textValue(text),now(),'inbound');run("UPDATE support_tickets SET status='open',updated_at=? WHERE id=?",now(),tid);audit(id,'followup',tid);return ticket(id,tid);});}
  function preview(id,tid,text){return tx(()=>{const t=ticket(id,tid);admin(id,roleFor(t));requireThat(t.status!=='closed','Обращение закрыто. Сначала откройте его.');const did=randomUUID();run('INSERT INTO support_drafts VALUES(?,?,?,?,?,NULL)',did,tid,id,textValue(text),now());audit(id,'reply_preview',tid);return one('SELECT * FROM support_drafts WHERE id=?',did);});}
  function reply(id,did){return tx(()=>{const draft=one('SELECT * FROM support_drafts WHERE id=?',did);requireThat(draft?.admin_id===id,'Предпросмотр принадлежит другому сотруднику.');const t=ticket(id,draft.ticket_id);admin(id,roleFor(t));if(draft.sent_message_id)return one('SELECT * FROM ticket_messages WHERE id=?',draft.sent_message_id);requireThat(t.status!=='closed','Обращение закрыто.');const mid=randomUUID();run('INSERT INTO ticket_messages VALUES(?,?,?,?,?,?)',mid,t.id,id,draft.text,now(),'outbound');run('UPDATE support_drafts SET sent_message_id=? WHERE id=?',mid,did);run("UPDATE support_tickets SET status='answered',assigned_id=?,updated_at=? WHERE id=?",id,now(),t.id);const result=outbox.enqueue({key:`support-reply:${mid}`,recipient:t.author_id,kind:'reply',dueAt:now(),data:{message_id:mid}});requireThat(!result?.then,'Ответ должен сохраняться синхронно.');audit(id,'reply_sent',t.id);store.event('support_replied',id,{ticket_id:t.id,message_id:mid});return one('SELECT * FROM ticket_messages WHERE id=?',mid);});}
  function preparation(job){if(job.kind!=='reply')return;const m=one("SELECT * FROM ticket_messages WHERE id=? AND direction='outbound'",job.data?.message_id);if(!m)return;const t=one('SELECT * FROM support_tickets WHERE id=?',m.ticket_id);if(!t||!authorized(m.author_id,roleFor(t))||t.author_id!==job.recipient)return;if(one('SELECT id FROM deletion_requests WHERE account_id=?',t.author_id))return;return {recipient:t.author_id,ticketId:t.id,text:t.category==="psychology"?"Поддержка ответила":"Поддержка ответила · №"+t.id.slice(0,8)+"\n\n"+m.text,reply_markup:{inline_keyboard:[[button("Открыть обращение","support-ticket:"+t.id)]]}};}
  function setState(id,tid,status){return tx(()=>{const t=ticket(id,tid);admin(id,roleFor(t));requireThat(['open','assigned','answered','closed'].includes(status),'Неизвестное состояние.');run('UPDATE support_tickets SET status=?,assigned_id=?,updated_at=? WHERE id=?',status,id,now(),tid);audit(id,`state:${status}`,tid);return ticket(id,tid);});}
  function requestDeletion(id){return tx(()=>{requireThat(store.account(id),'Аккаунт не найден.');let request=one("SELECT * FROM deletion_requests WHERE account_id=? AND status='requested'",id);if(request)return request;const rid=randomUUID();run('INSERT INTO deletion_requests VALUES(?,?,?,?,NULL)',rid,id,'requested',now());run('UPDATE accounts SET marketing=0 WHERE id=?',id);if(one("SELECT name FROM sqlite_master WHERE type='table' AND name='notification_preferences'"))run('UPDATE notification_preferences SET enabled=0 WHERE account_id=?',id);if(one("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox'"))run("UPDATE outbox SET status='cancelled' WHERE recipient=? AND status IN ('pending','leased','retry','sending')",id);audit(id,'deletion_requested',rid);return one('SELECT * FROM deletion_requests WHERE id=?',rid);});}
  function resolveDeletion(id,rid){return tx(()=>{admin(id,'orders');const r=one('SELECT * FROM deletion_requests WHERE id=?',rid);requireThat(r,'Запрос не найден.');run("UPDATE deletion_requests SET status='reviewed',resolved_at=COALESCE(resolved_at,?) WHERE id=?",now(),rid);audit(id,'deletion_reviewed',rid);return one('SELECT * FROM deletion_requests WHERE id=?',rid);});}
  const tableExists = (name) => Boolean(one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
  function erase(id, rid) {
    return tx(() => {
      admin(id, "orders");
      const request = one("SELECT * FROM deletion_requests WHERE id=?", rid);
      requireThat(request && ["reviewed", "erased"].includes(request.status), "Сначала проверьте запрос.");
      if (request.status === "erased") return request;
      const subject = request.account_id;
      requireThat(!authorized(subject, "orders") && !authorized(subject, "support") && !authorized(subject, "psychology"),
        "Сначала отзовите служебный доступ этого аккаунта.");
      const member = family?.access(subject);
      if (member?.role === "parent" && member.parent_id === subject) repair(id, member.id);
      if (member?.role === "athlete" || member?.role === "shared") {
        repair(id, member.id);
        if (tableExists("training_slots")) run("DELETE FROM training_slots WHERE enrollment_id=?", member.id);
        if (tableExists("habits")) run("DELETE FROM habits WHERE enrollment_id=?", member.id);
        if (tableExists("block_progress")) run("DELETE FROM block_progress WHERE enrollment_id=?", member.id);
        run("UPDATE participants SET name=NULL,preferred=NULL,zone=?,version=version+1,updated_at=? WHERE enrollment_id=?",
          store.config.zone, now(), member.id);
        run("DELETE FROM events WHERE json_extract(data,'$.enrollment_id')=?", member.id);
      }
      run("DELETE FROM support_drafts WHERE ticket_id IN (SELECT id FROM support_tickets WHERE author_id=?)", subject);
      run("DELETE FROM ticket_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE author_id=?)", subject);
      run("DELETE FROM support_tickets WHERE author_id=?", subject);
      run("DELETE FROM events WHERE account_id=?", subject);
      run("DELETE FROM promo_attempts WHERE buyer_id=?", subject);
      if (tableExists("progress_decisions")) run("DELETE FROM progress_decisions WHERE athlete_id=? OR parent_id=?",subject,subject);
      if (tableExists("family_requests")) run("DELETE FROM family_requests WHERE account_id=?", subject);
      if (tableExists("notification_preferences")) run("DELETE FROM notification_preferences WHERE account_id=?", subject);
      if (tableExists("decline_reasons")) run("DELETE FROM decline_reasons WHERE account_id=?", subject);
      if (tableExists("learning_forms")) run("DELETE FROM learning_forms WHERE account_id=?", subject);
      for (const table of ["learning_address", "learning_rules_pending", "learning_rules_acceptance", "beta_choices", "beta_steps"]) {
        if (tableExists(table)) run(`DELETE FROM ${table} WHERE account_id=?`, subject);
      }
      if (tableExists("outbox_temporary_history")) run("DELETE FROM outbox_temporary_history WHERE recipient=?", subject);
      if (tableExists("outbox")) run("DELETE FROM outbox WHERE recipient=?", subject);
      run("UPDATE orders SET status='cancelled' WHERE buyer_id=? AND status='pending'", subject);
      run("UPDATE accounts SET name=NULL,username=NULL,source=NULL,audience=NULL,marketing=0,deleted_at=? WHERE id=?", now(), subject);
      run("UPDATE deletion_requests SET status='erased',resolved_at=? WHERE id=?", now(), rid);
      audit(id, "deletion_executed", rid);
      return one("SELECT * FROM deletion_requests WHERE id=?", rid);
    });
  }
  function repair(id,enrollmentId,options={}){admin(id,'orders');requireThat(family,'Семейный модуль недоступен.');return tx(()=>{const result=family.repair(enrollmentId,{actorId:id,restoreShared:options.restoreShared===true});audit(id,'family_repair',enrollmentId);return result;});}
  async function suggestDraft(id, tid, redactedQuestion) {
    const item = ticket(id, tid);
    admin(id, "support");
    requireThat(["technical", "organization"].includes(item.category), "Черновики разрешены только по техническим и организационным вопросам.");
    requireThat(typeof draftProvider === "function", "Подготовка черновиков не подключена.");
    return textValue(await draftProvider({ category: item.category, question: textValue(redactedQuestion) }));
  }
  function listFor(id, staff, requestedPage = 0, token) {
    if (staff) requireThat(["support", "psychology", "orders"].some((role) => authorized(id, role)), "Админка доступна только сотруднику.");
    const tickets = staff
      ? all("SELECT * FROM support_tickets ORDER BY (status='open') DESC,updated_at DESC,rowid DESC").filter((item) => item.author_id !== id && authorized(id, roleFor(item)))
      : all("SELECT * FROM support_tickets WHERE author_id=? ORDER BY updated_at DESC", id);
    const page = Math.min(requestedPage, Math.max(0, Math.ceil(tickets.length / 12) - 1));
    const prefix = staff ? "support-admin-list:" : "support-my-list:";
    return screen((staff ? "Обращения и запросы" : "Мои обращения") + (tickets.length ? "" : "\n\nОбращений пока нет."),
      staff && authorized(id, "orders") && [button("Статистика и промокоды", "staff-stats"), button("Семейные привязки", "support-families")],
      staff && authorized(id, "orders") && [button("Запросы удаления", "support-deletions")],
      ...tickets.slice(page * 12, page * 12 + 12).map((item) => [button("№" + item.id.slice(0, 8) + " · " +
        categories[item.category] + " · " + states[item.status], (token ? "support-c:" + token + ":" : "support-ticket:") + item.id)]),
      [page > 0 && button("Предыдущая", (token ? "support-list:" + token + ":" : prefix) + (page - 1)), tickets.length > (page + 1) * 12 && button("Дальше", (token ? "support-list:" + token + ":" : prefix) + (page + 1))].filter(Boolean),
      [button("Назад", token ? "support-category:" + token : staff ? (ownerIds.has(id) ? "owner:home" : "settings") : "help"), menu]);
  }
  function showTicket(id, tid, requestedPage, token, listPage = 0) {
    const t = ticket(id, tid), staff = t.author_id !== id && authorized(id, roleFor(t));
    const page = Math.min(t.messages.length - 1, Math.max(0, requestedPage ?? t.messages.length - 1));
    const message = t.messages[page];
    const delivery = staff ? one("SELECT status FROM outbox WHERE key=?", "support-reply:" + message.id)?.status : undefined;
    return screen("№" + tid.slice(0,8) + " · " + states[t.status] + "\n" + categories[t.category] + " · " + (page + 1) + "/" + t.messages.length + "\n\n" +
      (message.direction === "inbound" ? "Автор: " : "Ответ: ") + message.text + (delivery ? "\n\nДоставка: " + (deliveryStates[delivery] ?? delivery) : ""),
    [page > 0 && button("Предыдущая", (token ? "support-cpage:" + token + ":" : "support-page:" + tid + ":") + (page - 1)),
      page < t.messages.length - 1 && button("Дальше", (token ? "support-cpage:" + token + ":" : "support-page:" + tid + ":") + (page + 1))].filter(Boolean),
    ...(staff && delivery === "uncertain" && authorized(id, "orders") ? [[button("Сверить доставку", "support-reconcile:" + message.id)]] : []),
    ...(staff ? t.status === 'closed' ? [[button("Открыть заново", "support-assign:" + tid)]] : [[button("Ответить", "support-reply:" + tid)], [button("Взять в работу", "support-assign:" + tid),
      button("Закрыть", "support-close:" + tid)]] : [[button("Продолжить диалог", token ? "support-cmore:" + token + ":" + tid : "support-more:" + tid)]]),
    [button("Назад", token ? "support-list:" + token + ":" + listPage : staff ? "support-admin-list:0" : "tickets"), menu]);
  }
  function handle({id,action,input,form,begin,clear,context={}}){
    const legal = action === 'documents' || /^legal(?:-settings)?(?::|$)/.test(action);
    const relevant=legal||['help','tickets','admin','privacy'].includes(action)||action.startsWith('support-')||(action==='input'&&form?.kind?.startsWith('support-'));
    if(!relevant)return;requireThat(!context.chatType||context.chatType==='private','Обращения доступны только в личном чате.');requireThat(!context.chat?.type||context.chat.type==='private','Обращения доступны только в личном чате.');
    requireThat((!context.chat || context.chat.id===id) && (!context.user || (context.user.id===id && !context.user.is_bot)), 'Откройте личный чат с ботом.');
    if (ownerIds.has(id) && (action.startsWith('support-') || form?.kind?.startsWith('support-'))) {
      requireThat(context.chatType === 'private', 'Откройте личный чат с ботом.');
    }
    if (legal) return legalScreen(legalDocuments?.(), action === 'documents' ? 'legal' : action);
    const categoryScreen = token => screen('Поддержка поможет с общими, техническими и организационными вопросами. На общем аккаунте историю обращений видят все, у кого есть к нему доступ.',[button('Написать в поддержку',`support-ask${token?':'+token:''}`)],[button('Мои обращения',token?`support-list:${token}:0`:'tickets')],[button('Данные и удаление',token?`support-privacy:${token}`:'privacy')],...(token?[[button('Назад',`support-back:${token}`)]]:[]),
      !token && [button('📄 Документы курса','legal')],[menu]);
    const stale = () => screen('Этот экран устарел. Откройте актуальное меню.',[menu]);
    const validContext = token => {
      if(!token || !['support-homework','support-more'].includes(form?.kind) || form.token!==token || !form.blockId || !form.enrollmentId) return false;
      requireThat(homeworkView?.(id,form.blockId,form.enrollmentId),'Задание недоступно. Откройте актуальный экран курса.');
      return true;
    };
    const contextData = () => ({blockId:form.blockId,enrollmentId:form.enrollmentId,token:form.token});
    const privacyScreen = (token, settings = false) => screen('Можно зарегистрировать запрос на удаление данных. Рассылки остановятся сразу. Сотрудник согласует удаление личного содержимого и необходимые сроки хранения платёжных записей. Это не автоматическое подтверждение удаления.',[button('Запросить удаление данных',token?'support-cdelete:'+token:settings?'support-settings-delete':'support-delete','danger')],[button('Назад',token?'support-category:'+token:settings?'settings':'help')],[menu]);
    if(action==='help'){clear();return categoryScreen();}
    if(action.startsWith('support-homework:')){
      const blockId=action.slice('support-homework:'.length), result=homeworkView?.(id,blockId);
      requireThat(result,'Задание недоступно. Откройте актуальный экран курса.');
      const token=randomUUID().slice(0,12);begin('support-homework',{blockId,enrollmentId:result.enrollmentId,token});return categoryScreen(token);
    }
    if(action.startsWith('support-back:')){
      const token=action.slice('support-back:'.length);
      if(!['support-homework','support-ask'].includes(form?.kind)||!form.blockId||form.token!==token)return screen('Этот экран устарел. Откройте актуальное меню.',[menu]);
      const result=homeworkView?.(id,form.blockId,form.enrollmentId);
      requireThat(result,'Задание недоступно. Откройте актуальный экран курса.');
      clear();return result.view;
    }
    if(action==='support-urgent'||action.startsWith('support-urgent:')){
      const token=action==='support-urgent'?undefined:action.slice('support-urgent:'.length);
      if(token!==undefined){
        if(!token||!['support-homework','support-ask'].includes(form?.kind)||form.token!==token||!form.blockId)return screen('Этот экран устарел. Откройте актуальное меню.',[menu]);
        requireThat(homeworkView?.(id,form.blockId,form.enrollmentId),'Задание недоступно. Откройте актуальный экран курса.');
      }
      return categoryScreen(token);
    }
    if(action==='support-return'){
      if(form?.kind!=='support-ask')return screen('Этот экран устарел. Откройте актуальное меню.',[menu]);
      if(form.token){requireThat(homeworkView?.(id,form.blockId,form.enrollmentId),'Задание недоступно. Откройте актуальный экран курса.');begin('support-homework',{blockId:form.blockId,enrollmentId:form.enrollmentId,token:form.token});return categoryScreen(form.token);}
      clear();return categoryScreen();
    }
    if(action==='support-settings-data')return privacyScreen(undefined,true);
    if(action==='privacy')return privacyScreen();
    if(action==='support-delete'||action==='support-settings-delete')return screen('Подтвердите запрос. Напоминания для этого аккаунта будут остановлены.',[button('Подтвердить запрос','support-delete-confirm','danger')],[button('Назад',action==='support-settings-delete'?'support-settings-data':'privacy')],[menu]);
    if(action==='support-delete-confirm'){requestDeletion(id);return screen('Запрос зарегистрирован. Рассылки для этого аккаунта остановлены. Сотрудник должен проверить и выполнить удаление по согласованным правилам.',[menu]);}
    if(action==='tickets')return listFor(id,false);
    if(action==='admin')return listFor(id,true);
    const [op,key,page]=action.split(':');
    if (['support-category','support-privacy','support-cdelete','support-cconfirm','support-list','support-c','support-cpage','support-cmore'].includes(op)) {
      if (!validContext(key)) return stale();
      if (form.kind==='support-more' && (op!=='support-c' || page!==form.ticketId)) return stale();
      if (op==='support-category') { if(form.kind==='support-more')begin('support-homework',contextData()); return categoryScreen(key); }
      if (op==='support-privacy') return privacyScreen(key);
      if (op==='support-cdelete') return screen('Подтвердите запрос. Напоминания для этого аккаунта будут остановлены.',[button('Подтвердить запрос','support-cconfirm:'+key,'danger')],[button('Назад','support-privacy:'+key)],[menu]);
      if (op==='support-cconfirm') { requestDeletion(id); clear(); return screen('Запрос зарегистрирован. Рассылки для этого аккаунта остановлены. Сотрудник должен проверить и выполнить удаление по согласованным правилам.',[menu]); }
      if (op==='support-list' && /^\d{1,6}$/.test(page??'')) { const listPage=Number(page); begin('support-homework',{...contextData(),listPage}); return listFor(id,false,listPage,key); }
      if (op==='support-c' && /^[a-f0-9-]{36}$/.test(page??'')) { const item=ticket(id,page); requireThat(item.author_id===id,'Диалог доступен автору.'); const listPage=form.listPage??0; begin('support-homework',{...contextData(),listPage,ticketId:page}); return showTicket(id,page,undefined,key,listPage); }
      if (op==='support-cpage' && /^\d{1,6}$/.test(page??'') && form.ticketId) { const item=ticket(id,form.ticketId); requireThat(item.author_id===id,'Диалог доступен автору.'); return showTicket(id,item.id,Number(page),key,form.listPage??0); }
      if (op==='support-cmore' && page===form.ticketId) { const item=ticket(id,page); requireThat(item.author_id===id,'Диалог доступен автору.'); begin('support-more',{...contextData(),ticketId:page,listPage:form.listPage??0}); return screen('Отправьте продолжение обращения.',[button('Назад','support-c:'+key+':'+page)]); }
      return stale();
    }
    if (["support-admin-list", "support-my-list"].includes(op) && /^\d{1,6}$/.test(key ?? "")) {
      return listFor(id, op === "support-admin-list", Number(key));
    }
    if (op === "support-deletions" || op === "support-families") {
      admin(id, "orders");
      const offset = /^\d{1,5}$/.test(key ?? "") ? Number(key) * 15 : 0;
      const deletion = op === "support-deletions";
      const entries = deletion
        ? all("SELECT id,account_id FROM deletion_requests WHERE status IN ('requested','reviewed') ORDER BY created_at DESC LIMIT 16 OFFSET ?", offset)
        : all(`SELECT id,buyer_id,shared_locked FROM enrollments
          WHERE parent_id IS NOT NULL OR (buyer_role='parent' AND athlete_id IS NOT NULL) OR shared_locked=1
          ORDER BY created_at DESC LIMIT 16 OFFSET ?`, offset);
      return screen(deletion ? "Запросы удаления" : "Семейные привязки", ...entries.slice(0, 15).map((entry) =>
        [button(deletion ? "Запрос аккаунта " + entry.account_id : "Покупатель " + entry.buyer_id,
          deletion ? "support-deletion:" + entry.id : (entry.shared_locked ? "support-restore:" : "support-repair:") + entry.id)]),
      [offset > 0 && button("Назад", op + ":" + (offset / 15 - 1)), entries.length > 15 && button("Дальше", op + ":" + (offset / 15 + 1))].filter(Boolean),
      [button("Админка", "admin")]);
    }
    if (op === 'support-reconcile') {
      admin(id, 'orders');
      requireThat(one("SELECT 1 FROM outbox WHERE key=? AND status='uncertain'", 'support-reply:' + key), 'Отправка не ожидает сверки.');
      return screen('Проверьте доставку по независимым данным. Повторная отправка может создать дубликат.',
        [button('Подтвердить доставку', 'support-resend:sent:' + key)],
        [button('Повторить отправку', 'support-resend:retry:' + key, 'danger')],
        [button('Отменить', 'support-resend:cancelled:' + key)], [button('Админка', 'support-admin-list:0')]);
    }
    if (op === 'support-resend') {
      admin(id, 'orders'); outbox.reconcile(id, 'support-reply:' + page, key);
      return screen('Решение сверки сохранено.', [button('Админка', 'support-admin-list:0')]);
    }
    if(op==='support-new') { clear(); return categoryScreen(); }
    if(op==='support-ask'){
      if(key && (form?.kind!=='support-homework'||form.token!==key))return screen('Этот экран устарел. Откройте актуальное меню.',[menu]);
      if(key)requireThat(homeworkView?.(id,form.blockId,form.enrollmentId),'Задание недоступно. Откройте актуальный экран курса.');
      const homework=key?{blockId:form.blockId,enrollmentId:form.enrollmentId,token:key}:{};
      begin('support-ask',homework);return screen('Напишите сообщение в поддержку.',[button('Назад','support-return')]);}
    if(op==='support-ticket'){if(form?.kind==='support-more' && form.ticketId===key)clear();return showTicket(id,key);}
    if(op==='support-page' && /^\d{1,6}$/.test(page ?? "")) return showTicket(id,key,Number(page));
    if(op==='support-more'){const t=ticket(id,key);requireThat(t.author_id===id,'Диалог доступен автору.');begin('support-more',{ticketId:key});return screen('Отправьте продолжение обращения.',[button('Назад','support-ticket:'+key)]);}
    if (op === 'support-reply') {
      const t = ticket(id, key);
      admin(id, roleFor(t));
      requireThat(t.author_id !== id && t.status !== 'closed', 'Нельзя ответить на это обращение.');
      begin('support-reply', { ticketId: key, last: t.messages.at(-1).id });
      return screen('Введите ответ на обращение №' + key.slice(0,8) + '. Перед отправкой вы сможете его проверить.',
        [button('Отмена', 'support-ticket:' + key)]);
    }
    if (op === 'support-send') {
      requireThat(form?.kind === 'support-confirm' && form.draftId === key, 'Подтверждение устарело.');
      const t = ticket(id, form.ticketId);
      requireThat(t.messages.at(-1).id === form.last && t.status === form.status && t.assigned_id === form.assigned,
        'Диалог изменился. Откройте обращение заново.');
      reply(id, key);
      clear();
      return screen('Ответ на обращение №' + t.id.slice(0,8) + ' в очереди на отправку.',
        [button('Открыть обращение', 'support-ticket:' + t.id)], [button('Все обращения', 'support-admin-list:0')]);
    }
    if(op==='support-close'||op==='support-assign'){setState(id,key,op==='support-close'?'closed':'assigned');return showTicket(id,key);}
    if(op==='support-deletion'){admin(id,'orders');const r=one('SELECT * FROM deletion_requests WHERE id=?',key);requireThat(r,'Запрос не найден.');return screen(`Запрос удаления аккаунта ${r.account_id}. Требуется ручная проверка содержания, согласий и сроков хранения. Отметка означает проверку запроса, а не удаление данных.`,[button('Отметить проверенным',`support-resolve:${key}`)],[button('Админка','support-admin-list:0')]);}
    if(op==='support-resolve'){resolveDeletion(id,key);return screen('Запрос отмечен проверенным. Удаление личных данных и прекращение доступа требуют отдельного подтверждения. Платёжная запись остаётся.',
      [button('Подтвердить удаление',`support-erase:${key}`,'danger')],[button('Админка','support-admin-list:0')]);}
    if(op==='support-erase'){erase(id,key);return screen('Личные данные удалены из рабочей базы.',[button('Админка','support-admin-list:0')]);}
    if(op==='support-repair'){admin(id,'orders');const enrollment=one("SELECT buyer_role FROM enrollments WHERE id=?",key);requireThat(enrollment,'Участник не найден.');return screen(enrollment.buyer_role==='athlete'?'Отозвать доступ приглашённого родителя? Спортсмен сохранит свой курс.':'Отозвать привязку и заблокировать общий доступ? История участника сохраняется.',[button('Подтвердить отзыв',`support-repair-confirm:${key}`,'danger')],[button('Админка','support-admin-list:0')]);}
    if(op==='support-repair-confirm'){const member=repair(id,key);return screen(member?.buyer_role==='athlete'?'Доступ приглашённого родителя отозван.':'Привязка отозвана. Общий доступ заблокирован.',[button('Админка','support-admin-list:0')]);}
    if(op==='support-restore'){admin(id,'orders');return screen('Восстановить прохождение на аккаунте покупателя? Сначала проверьте заказ и личность участника.',
      [button('Подтвердить восстановление','support-restore-confirm:'+key,'danger')],[button('Админка','support-admin-list:0')]);}
    if(op==='support-restore-confirm'){admin(id,'orders');requireThat(one("SELECT id FROM enrollments WHERE id=? AND shared_locked=1 AND athlete_id IS NULL",key),
      'Общий доступ нельзя восстановить из этого состояния.');repair(id,key,{restoreShared:true});return screen('Общий доступ восстановлен.',[button('Админка','support-admin-list:0')]);}
    if(action==='input'){
      if(form.kind==='support-new'){clear();return categoryScreen();}
      if(form.kind==='support-ask'){const t=create(id,'general',input);clear();return showTicket(id,t.id);}
      if(form.kind==='support-more'){if(form.token){if(!validContext(form.token))return stale();followup(id,form.ticketId,input);const token=form.token,tid=form.ticketId,listPage=form.listPage??0;begin('support-homework',{...contextData(),ticketId:tid,listPage});return showTicket(id,tid,undefined,token,listPage);}followup(id,form.ticketId,input);clear();return showTicket(id,form.ticketId);}
      if (form.kind === 'support-reply') {
        const t = ticket(id, form.ticketId);
        requireThat(t.messages.at(-1).id === form.last, 'В диалоге новое сообщение. Откройте обращение заново.');
        const d = preview(id, t.id, input);
        begin('support-confirm', { ticketId:t.id, last:form.last, draftId:d.id, status:t.status, assigned:t.assigned_id });
        return screen('Предпросмотр ответа · №' + t.id.slice(0,8) + '\n\n' + d.text,
          [button('Отправить', 'support-send:' + d.id, 'success')], [button('Отмена', 'support-ticket:' + t.id)]);
      }
      if (form.kind === 'support-confirm') return screen('Проверьте ответ или откройте обращение заново.', [button('Открыть обращение', 'support-ticket:' + form.ticketId)]);
    }
  }
  return {handle,preparation,authorized,openCount,create,ticket,followup,preview,reply,setState,requestDeletion,resolveDeletion,erase,repair,suggestDraft,draftEnabled:typeof draftProvider==='function'};
}
