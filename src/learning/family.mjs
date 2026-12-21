import { machines } from '../architecture/contracts.mjs';
import { randomBytes, randomInt, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { button, screen, menu, course, migrate, requireThat } from './ui.mjs';

export function createFamily(store, { username = '', remindersEnabled = false, authorizeRepair = () => false } = {}) {
  const { one, run, all, tx, now } = store;
  const hmac = value => createHmac('sha256', store.secret).update(value).digest('hex');
  migrate(store, 'family-1', `
    CREATE TABLE family_links(enrollment_id TEXT PRIMARY KEY REFERENCES enrollments(id),athlete_id INTEGER NOT NULL UNIQUE,reviewed INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE family_invites(id TEXT PRIMARY KEY,enrollment_id TEXT NOT NULL REFERENCES enrollments(id),token_hash TEXT NOT NULL UNIQUE,expires_at INTEGER NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE family_requests(id TEXT PRIMARY KEY,invite_id TEXT NOT NULL REFERENCES family_invites(id),athlete_id INTEGER NOT NULL,code_hash TEXT NOT NULL,expires_at INTEGER NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,verified_version INTEGER,UNIQUE(invite_id,athlete_id));
    CREATE TABLE family_audit(id TEXT PRIMARY KEY,enrollment_id TEXT NOT NULL,actor_id INTEGER NOT NULL,created_at INTEGER NOT NULL,operation TEXT NOT NULL);
  `);
  migrate(store, 'family-2', `
    ALTER TABLE family_links RENAME COLUMN athlete_id TO account_id;
    ALTER TABLE family_requests RENAME COLUMN athlete_id TO account_id;
    ALTER TABLE family_links ADD COLUMN role TEXT NOT NULL DEFAULT 'athlete';
    ALTER TABLE family_invites ADD COLUMN role TEXT NOT NULL DEFAULT 'athlete';
  `);
  migrate(store, 'family-choice-1', `
    CREATE TABLE family_choices(enrollment_id TEXT PRIMARY KEY REFERENCES enrollments(id), mode TEXT NOT NULL CHECK(mode IN ('choose','shared','invite'))) STRICT;
  `);
  run("INSERT OR IGNORE INTO learning_receipts SELECT 'family:' || r.id,r.account_id,'family',i.enrollment_id,r.expires_at FROM family_requests r JOIN family_invites i ON i.id=r.invite_id WHERE r.status='accepted'");
  const inviteMachine=machines.find(m=>m.id==='family');
  const requestMachine=machines.find(m=>m.id==='family-request');
  function traceRequest(id,event,actor) { const t=requestMachine.transitions.find(t=>t.eventId==='family_request_'+event); store.event('architecture_transition',actor,{machineId:requestMachine.id,transitionId:t.id,ruleIds:t.ruleIds,effects:[],reference:id}); }
  function change(machine,table,row,target,actor) {
    if (row.status===target) return;
    const t=machine.transition(row.status,target);
    if (!t) throw new Error('Недопустимый переход семейного доступа.');
    run(`UPDATE ${table} SET status=? WHERE id=? AND status=?`,target,row.id,row.status);
    store.event('architecture_transition',actor,{machineId:machine.id,transitionId:t.id,ruleIds:t.ruleIds,effects:t.effects,reference:row.id});
  }
  function moveInvites(enrollment,target,actor,onlyOpen=false) {
    for (const row of all('SELECT id,status FROM family_invites WHERE enrollment_id=?',enrollment))
      if (!onlyOpen || row.status==='open') change(inviteMachine,'family_invites',row,target,actor);
  }
  function moveRequests(enrollment,acceptedId,actor) {
    for (const row of all('SELECT r.id,r.status FROM family_requests r JOIN family_invites i ON i.id=r.invite_id WHERE i.enrollment_id=?',enrollment))
      change(requestMachine,'family_requests',row,row.id===acceptedId?'accepted':'closed',actor);
  }
  const self = e => e.buyer_role === 'athlete';
  const slot = e => one('SELECT * FROM family_links WHERE enrollment_id=? AND active=1', e.id);
  const activeEnrollment = id => one("SELECT e.* FROM enrollments e JOIN orders o ON o.id=e.order_id WHERE e.id=? AND o.status IN ('paid','granted')", id);
  function access(id) {
    if (store.account(id)?.deleted_at != null) return;
    const e = one(`SELECT e.* FROM enrollments e JOIN orders o ON o.id=e.order_id WHERE o.status IN ('paid','granted') AND
      (e.buyer_id=? OR EXISTS(SELECT 1 FROM family_links l WHERE l.enrollment_id=e.id AND l.account_id=? AND l.active=1))`, id, id);
    if (!e) return;
    const link = slot(e);
    if (e.buyer_id === id) {
      if (self(e)) return {...e, role:'athlete', reviewed:1};
      return {...e, role:link && link.role==='athlete' && e.athlete_id===link.account_id ? 'parent' : e.shared_locked ? 'locked' : ['choose','invite'].includes(one('SELECT mode FROM family_choices WHERE enrollment_id=?',e.id)?.mode) ? 'parent' : 'shared'};
    }
    if (link?.account_id===id && link.role==='parent' && self(e) && e.parent_id===id) return {...e,role:'parent'};
    if (link?.account_id===id && link.role==='athlete' && !self(e) && e.athlete_id===id) return {...e,role:'athlete',reviewed:link.reviewed};
  }
  const hasInviteHistory = id => Boolean(one('SELECT 1 FROM family_requests WHERE account_id=? LIMIT 1',id));
  const buyer = id => { const e=access(id); requireThat(e && e.buyer_id===id && ['shared','parent','athlete'].includes(e.role),'Приглашение доступно покупателю активного курса.'); return e; };
  const available = id => store.account(id)?.deleted_at == null &&
    !one("SELECT e.id FROM enrollments e JOIN orders o ON o.id=e.order_id WHERE o.status IN ('paid','granted') AND (e.buyer_id=? OR e.athlete_id=? OR e.parent_id=?)",id,id,id) &&
    !one('SELECT 1 FROM family_links WHERE account_id=? AND active=1',id) &&
    !one("SELECT id FROM orders WHERE buyer_id=? AND status='pending' AND expires_at>?",id,now());
  function initializeChoice(enrollment) {
    if (enrollment.buyer_role === 'parent') run("INSERT OR IGNORE INTO family_choices VALUES(?,'choose')", enrollment.id);
  }
  function choose(id, mode) { return tx(() => {
    requireThat(['shared','invite'].includes(mode),'Неизвестный вариант участия.');
    const e=buyer(id);requireThat(!self(e) && !slot(e) && !e.shared_locked,'Вариант участия больше нельзя изменить.');
    if (mode==='shared') moveInvites(e.id,'revoked',id,true);
    run('INSERT INTO family_choices VALUES(?,?) ON CONFLICT(enrollment_id) DO UPDATE SET mode=excluded.mode',e.id,mode);
    return access(id);
  }); }
  function createInvite(id, recoveryId) { return tx(() => {
    let e=buyer(id);requireThat(!slot(e),'Участник семьи уже подключён.');
    if (!self(e) && e.role==='shared' && recoveryId===undefined) e=choose(id,'invite');
    if(recoveryId!==undefined){const old=one('SELECT * FROM family_invites WHERE id=?',recoveryId);requireThat(old && old.enrollment_id===e.id && old.status==='open' && old.expires_at<=now() && old.role===(self(e)?'parent':'athlete') && (self(e) || ['shared','parent'].includes(e.role)) && !one("SELECT 1 FROM family_invites WHERE enrollment_id=? AND status='open' AND id<>?",e.id,old.id),'Ссылка больше недоступна для обновления.');}
    moveInvites(e.id,'revoked',id,true);
    const token=randomBytes(24).toString('base64url');const inviteId=randomUUID();
    run('INSERT INTO family_invites(id,enrollment_id,token_hash,expires_at,status,role) VALUES(?,?,?,?,?,?)',inviteId,e.id,hmac(token),now()+3600000,'open',self(e)?'parent':'athlete');
    return {id:inviteId,token,url:`https://t.me/${username}?start=child_${token}`};
  }); }
  function liveInvite(inviteId) { const invite=one('SELECT * FROM family_invites WHERE id=?',inviteId);requireThat(inviteMachine.isLive(invite,now()),'Приглашение истекло, отозвано или исчерпало попытки.'); const e=one('SELECT * FROM enrollments WHERE id=?',invite.enrollment_id);const a=access(e.buyer_id);requireThat(a && a.buyer_id===e.buyer_id && (!['paykeeper-live-test','paykeeper-live'].includes(store.config.environment) || a.id===e.id) && (self(e) || ['shared','parent'].includes(a.role)) && !slot(e) && invite.role===(self(e)?'parent':'athlete'),'Привязка больше недоступна.'); return {invite,e}; }
  function issue(request,invite) {const code=String(randomInt(0,1000000)).padStart(6,'0');run('UPDATE family_requests SET code_hash=?,expires_at=?,version=version+1 WHERE id=?',hmac(`${request.id}:${code}`),Math.min(invite.expires_at,now()+600000),request.id);return {...one('SELECT * FROM family_requests WHERE id=?',request.id),code};}
  const invitationQuery = 'SELECT i.*, e.buyer_id FROM family_invites i JOIN enrollments e ON i.enrollment_id=e.id WHERE ';
  const invitationById = id => one(invitationQuery + 'i.id=?',id);
  const invitationByToken = token => typeof token === 'string' && /^[A-Za-z0-9_-]{32}$/.test(token)
    ? one(invitationQuery + 'i.token_hash=?',hmac(token)) : undefined;
  const invitationAvailable = (invite,guest) => inviteMachine.isLive(invite,now()) && available(guest) &&
    access(invite.buyer_id)?.id === invite.enrollment_id && !slot({id:invite.enrollment_id});
  function request(id,token) {return tx(()=>{
    requireThat(store.account(id),'Сначала откройте бот.');
    const found = token?.inviteId ? invitationById(token.inviteId) : invitationByToken(token);
    requireThat(found,'Некорректная ссылка.');
    const accepted=found && one("SELECT * FROM family_requests WHERE invite_id=? AND account_id=? AND status='accepted'",found.id,id);
    if(accepted){requireThat(access(id)?.id===found.enrollment_id && access(id)?.role===found.role,'Доступ отозван.');return {...accepted,role:found.role,accepted:true};}
    requireThat(!(found?.status==='open' && found.expires_at<=now()),'Ссылка истекла. Попросите пригласившего прислать новую ссылку.');
    const {invite}=liveInvite(found?.id??'');requireThat(available(id),'Этот аккаунт уже связан с покупкой.');
    if(invite.role==='athlete') run("UPDATE accounts SET audience='athlete',marketing=0 WHERE id=?", id);
    const existing=one('SELECT * FROM family_requests WHERE invite_id=? AND account_id=?',invite.id,id);
    if(existing){ requireThat(existing.status==='pending','Заявка закрыта.'); return {...existing,role:invite.role,needsReissue:true}; }
    const rid=randomUUID();run('INSERT INTO family_requests(id,invite_id,account_id,code_hash,expires_at,version,status) VALUES(?,?,?,?,?,?,?)',rid,invite.id,id,'',now(),0,'pending');return {...issue({id:rid},invite),role:invite.role};
  });}
  function reissue(id,requestId){return tx(()=>{const r=one('SELECT * FROM family_requests WHERE id=?',requestId);requireThat(r?.account_id===id && r.status==='pending','Код может обновить только автор заявки.');const {invite}=liveInvite(r.invite_id);requireThat(available(id),'Аккаунт уже связан с покупкой.');const result=issue(r,invite);traceRequest(r.id,'reissue',id);return result;});}
  function verify(id,inviteId,code,legal){return tx(()=>{
    const {invite,e}=liveInvite(inviteId);requireThat(e.buyer_id===id,'Только покупатель может проверить код.');
    const pending=all("SELECT * FROM family_requests WHERE invite_id=? AND status='pending'",invite.id);
    const matches=r=>r.code_hash.length===64 && timingSafeEqual(Buffer.from(r.code_hash),Buffer.from(hmac(`${r.id}:${code}`)));
    const candidate=pending.find(r=>r.expires_at>now() && matches(r));
    if(!candidate && pending.some(r=>r.expires_at<=now() && matches(r)))return {expired:true};
    if(!candidate){run('UPDATE family_invites SET attempts=attempts+1 WHERE id=?',invite.id);return {invalid:true};}
    if (legal && !legal.mayIdentify(candidate.account_id,invitationById(inviteId))) return {expired:true};
    run('UPDATE family_requests SET verified_version=? WHERE id=?',candidate.version,candidate.id);
    run('UPDATE family_requests SET code_hash=? WHERE id=?','',candidate.id);traceRequest(candidate.id,'verify',id);
    return {...candidate,role:invite.role,name:store.account(candidate.account_id)?.name??''};
  });}
  function confirm(id,requestId,version){return tx(()=>{
    const r=one('SELECT * FROM family_requests WHERE id=?',requestId);requireThat(r,'Заявка не найдена.');
    const inv=one('SELECT * FROM family_invites WHERE id=?',r.invite_id);const e=one('SELECT * FROM enrollments WHERE id=?',inv.enrollment_id);requireThat(e.buyer_id===id,'Подтверждать может только покупатель.');
    if(r.status==='accepted'){requireThat(r.version===Number(version) && r.verified_version===r.version && access(r.account_id)?.id===e.id,'Доступ отозван.');return access(r.account_id);}
    liveInvite(inv.id);requireThat(r.status==='pending' && r.version===Number(version) && r.verified_version===r.version && r.expires_at>now(),'Код изменился или истёк. Введите актуальный код.');requireThat(available(r.account_id),'Аккаунт уже связан с покупкой.');
    run('INSERT INTO family_links(enrollment_id,account_id,reviewed,active,role) VALUES(?,?,0,1,?)',e.id,r.account_id,inv.role);
    if(self(e)) run('UPDATE enrollments SET parent_id=? WHERE id=?',r.account_id,e.id);
    else run('UPDATE enrollments SET athlete_id=? WHERE id=?',r.account_id,e.id);
    if(inv.role==='athlete') run("UPDATE accounts SET audience='athlete',marketing=0 WHERE id=?", r.account_id);
    moveRequests(e.id,r.id,id);
    moveInvites(e.id,'closed',id);store.event('family_connected',id,{enrollment_id:e.id});run('INSERT OR IGNORE INTO learning_receipts VALUES(?,?,?,?,?)',`family:${r.id}`,r.account_id,'family',e.id,now());return access(r.account_id);
  });}
  function repair(enrollmentId,{actorId,restoreShared=false}={}){return tx(()=>{
    requireThat(authorizeRepair(actorId)===true,'Недостаточно прав для исправления привязки.');const e=one('SELECT * FROM enrollments WHERE id=?',enrollmentId);requireThat(e,'Участник не найден.');
    run('DELETE FROM family_links WHERE enrollment_id=?',e.id);if(self(e)) run('UPDATE enrollments SET parent_id=NULL WHERE id=?',e.id);
    else { run('UPDATE enrollments SET athlete_id=NULL,shared_locked=? WHERE id=?',restoreShared?0:1,e.id); if (restoreShared) run("INSERT INTO family_choices VALUES(?,'shared') ON CONFLICT(enrollment_id) DO UPDATE SET mode='shared'", e.id); }
    moveInvites(e.id,'revoked',actorId);moveRequests(e.id,null,actorId);
    run('INSERT INTO family_audit VALUES(?,?,?,?,?)',randomUUID(),e.id,actorId,now(),restoreShared?'restore_shared':'revoke');return access(e.buyer_id);
  });}
  function revokeGrantLinks(enrollment, actorId) {
    moveInvites(enrollment.id,'revoked',actorId,true);
    moveRequests(enrollment.id,null,actorId);
    run('DELETE FROM family_links WHERE enrollment_id=?',enrollment.id);
    if (self(enrollment)) run('UPDATE enrollments SET parent_id=NULL WHERE id=?',enrollment.id);
    else run('UPDATE enrollments SET athlete_id=NULL WHERE id=?',enrollment.id);
  }
  function review(id){const a=access(id);requireThat(a?.role==='athlete','Проверить профиль может спортсмен.');run('UPDATE family_links SET reviewed=1 WHERE enrollment_id=? AND account_id=? AND active=1',a.id,id);return access(id);}
  function expiredOwnerScreen(id,inviteId){
    const inv=one('SELECT * FROM family_invites WHERE id=?',inviteId);
    if(!inv || inv.status!=='open' || inv.expires_at>now())return;
    const e=access(id);
    if(!e || e.id!==inv.enrollment_id || e.buyer_id!==id || !(self(e) || ['shared','parent'].includes(e.role)) || slot(e) || inv.role!==(self(e)?'parent':'athlete'))return;
    return screen('Ссылка истекла. Создайте новую и отправьте участнику семьи.',[button('Создать новую ссылку','family-recover:'+inv.id)],[button('Назад','family')],[menu]);
  }
  const expiredRecipientScreen=()=>screen('Ссылка истекла. Попросите пригласившего прислать новую ссылку.',[menu]);
  function confirmationScreen(id, action, beta) {
    const [,rid,version] = action.split(':');
    const r = one(`SELECT r.account_id,i.role FROM family_requests r JOIN family_invites i ON r.invite_id=i.id
      JOIN enrollments e ON i.enrollment_id=e.id WHERE e.buyer_id=? AND r.id=? AND r.status='pending'
      AND r.version=? AND r.verified_version=r.version AND r.expires_at>?`,id,rid,Number(version),now());
    requireThat(r,'Код изменился или истёк. Введите актуальный код.');
    const account = store.account(r.account_id);
    const name = beta ? one('SELECT name FROM beta_guest_names WHERE request_id=?',rid)?.name || 'Имя не указано' : account.name ?? '';
    if (beta) run("DELETE FROM beta_guest_names WHERE request_id=?",rid);
    return screen(`Подключить аккаунт «${name}» (Telegram ID: ${r.account_id})? Роль: ${r.role==='parent'?'родитель':'спортсмен'}.`,
      [button(beta ? 'Проверил аккаунт' : 'Подтвердить',action)],[menu]);
  }
  function handle({id,action,input,form,begin,clear,betaLegal,context}){
    const current=access(id);
    if (['start','course'].includes(action) && current?.buyer_id===id && current.buyer_role==='parent' && one("SELECT 1 FROM family_choices WHERE enrollment_id=? AND mode='choose'",current.id)) return screen('Выберите, как проходить курс. Если пригласите спортсмена позже, он продолжит с сохранённого общего прогресса. При приглашении вам доступны все шесть блоков для чтения.'+(remindersEnabled?'\n\nУчебные уведомления включены по умолчанию. Их можно настроить или выключить в настройках.':''),[button('📱 Вместе на этом телефоне','family-choose:shared')],[button('👤 Пригласить спортсмена','family-choose:invite')]);
    if(action==='family'||action==='family:purchase'){if(form?.kind==='family-code')clear();const back=action==='family:purchase'?'purchase-complete':'settings';const member=access(id);if(member?.role==='parent' && member.buyer_id!==id)return screen('Вы подключены как родитель. Вам доступны библиотека курса и общий прогресс спортсмена.',[button('Назад',back),menu]);const a=buyer(id);if(slot(a))return screen(self(a)?'Родитель подключён. Ему доступен просмотр вашего курса и прогресса.':'Спортсмен подключён. Его профиль и прогресс общие для этой покупки.',[button('Назад',back),menu]);const invite=one("SELECT id FROM family_invites WHERE enrollment_id=? AND status='open' AND expires_at>? AND attempts<5",a.id,now());return screen(self(a)?'Ваш курс. Можно подключить одного родителя для просмотра.':'Выберите участие на общем аккаунте или приглашение спортсмена.',invite&&[button('Ввести код','family-code:'+invite.id),button('Отозвать ссылку','family-revoke','danger')],[button(self(a)?'👨‍👩‍👧 Пригласить родителя':'👤 Пригласить спортсмена',action==='family:purchase'?'family-new:purchase':'family-new')],!self(a)&&[button('📱 Вместе на этом телефоне','family-choose:shared')],[button('Назад',back)],[menu]);}
    if(action==='family-choose:shared'){choose(id,'shared');return screen('Можно проходить курс вместе на этом телефоне. Если позже подключите спортсмена, он продолжит с сохранённого общего прогресса.',[button('▶️ Открыть курс','course')],[button('👨‍👩‍👧 Семейный доступ','family')]);}
    if(action==='family-choose:invite'){choose(id,'invite');const inv=createInvite(id);return screen(`Вы можете читать все шесть блоков. Спортсмен продолжит с уже сохранённого общего прогресса. Отправьте ему ссылку, она действует один час:\n${inv.url}`,[button('🔢 Ввести код',`family-code:${inv.id}`)],[button('📚 Открыть библиотеку','course')],[menu]);}
    if(action==='family-revoke'){const a=buyer(id);moveInvites(a.id,'revoked',id,true);return screen('Ссылка отозвана.',[button('Семейный доступ','family'),course]);}
    if(action==='family-new' || action==='family-new:purchase' || action.startsWith('family-recover:')){const inv=createInvite(id,action.startsWith('family-new')?undefined:action.slice(15));return screen(`Отправьте участнику семьи ссылку. Она действует один час.\n${inv.url}`,[button('Ввести код',`family-code:${inv.id}`)],[button('Назад',action==='family-new:purchase'?'family:purchase':'family')],[menu]);}
    const tested = betaLegal?.eligible(id);
    const rememberIdentity = requestId => {
      if (!tested) return;
      run("DELETE FROM beta_guest_names WHERE request_id IN (SELECT id FROM family_requests WHERE expires_at<=?)",now());
      const name = [context.user?.first_name,context.user?.last_name].filter(Boolean).join(' ')
        .replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,160);
      if (name) run('INSERT OR REPLACE INTO beta_guest_names VALUES(?,?)',requestId,name);
    };
    if (action === 'child-start') {
      const invite = !tested && invitationByToken(input);
      if (invite?.status === 'open' && invite.expires_at <= now()) return expiredRecipientScreen();
      const r = request(id,input);
      if (r.accepted) return screen('Курс уже подключён.',[course]);
      rememberIdentity(r.id);
      const role = r.role === 'parent' ? 'родителя' : 'спортсмена';
      const text = !r.code ? 'Заявка уже открыта. Если код потерян, обновите его.' : tested
        ? `Передайте только покупателю код: ${r.code}. Он действует до 10 минут, пока действительна ссылка.`
        : `Передайте покупателю код: ${r.code}. Он действует 10 минут.`;
      return screen(`Приглашение для ${role}.\n` + text,[button('Получить новый код','family-reissue:' + r.id)],[menu]);
    }
    if (action.startsWith('family-reissue:')) {
      const req=one('SELECT * FROM family_requests WHERE id=?',action.slice(15));
      const inv=req && invitationById(req.invite_id);
      if (req?.account_id===id && req.status==='pending' && inv?.status==='open' && inv.expires_at<=now()) return expiredRecipientScreen();
      const r=reissue(id,action.slice(15));
      rememberIdentity(r.id);
      return screen(tested ? `Новый код: ${r.code}. Передайте его только покупателю. Код действует до 10 минут, пока действительна ссылка.`
        : `Новый код: ${r.code}. Передай покупателю.`,[button('Получить новый код','family-reissue:'+r.id)],[menu]);
    }
    if(action.startsWith('family-code:')){const recovery=expiredOwnerScreen(id,action.slice(12));if(recovery)return recovery;const {e}=liveInvite(action.slice(12));requireThat(e.buyer_id===id,'Код вводит покупатель.');begin('family-code',{inviteId:action.slice(12)});return screen('Введите шестизначный код участника семьи.',[button('Назад','family')]);}
    if(action==='input' && form?.kind==='family-code'){const recovery=expiredOwnerScreen(id,form.inviteId);if(recovery){clear();return recovery;}const r=verify(id,form.inviteId,input,betaLegal);if(r.expired)return screen('Код истёк. Попросите обновить код на аккаунте участника.',[button('Назад','family')]);if(r.invalid)return screen('Неверный код. Проверьте его у участника семьи.',[button('Назад','family')]);clear();return confirmationScreen(id,`family-confirm:${r.id}:${r.version}`,betaLegal?.eligible(id));}
    if(action.startsWith('family-confirm:')){const [,rid,v]=action.split(':');const a=confirm(id,rid,v);return screen(a.role==='parent'?'Родитель подключён. Ему доступен просмотр курса и прогресса.':'Спортсмен подключён. Ему доступны общий профиль и сохранённый прогресс, вам — библиотека всех шести блоков.'+(remindersEnabled?' Учебные уведомления включены по умолчанию; их можно настроить или выключить в настройках.':''),[menu]);}
    if(action==='family-reviewed'){review(id);return screen('Профиль проверен.',[menu]);}
  }
  return {handle,access,invitationById,invitationByToken,invitationAvailable,activeEnrollment,initializeChoice,choose,revokeGrantLinks,hasInviteHistory,createInvite,request,reissue,verify,confirm,repair,review};
}
