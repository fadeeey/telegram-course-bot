import { randomBytes, randomUUID } from 'node:crypto';
import { button, menu, migrate, screen } from './ui.mjs';

import { linkedSummary } from './family-progress-ui.mjs';
const disclosure = 'После подключения спортсмену будут доступны занятия, родителю — библиотека всех шести блоков. Сводка и уведомления о прогрессе останутся закрытыми.';
const declaration = action => 'Нажимая «'+action+'», вы заявляете, что вы родитель или иной законный представитель спортсмена. Сверка аккаунта не подтверждает полномочия представителя.';
const requestLabel = rid => 'Заявка № '+rid.slice(0,8).toUpperCase();
const unavailable = () => screen('Приглашение больше недоступно. Попросите покупателя прислать новую ссылку.', [menu]);
const key = rid => 'family-review:' + rid;
const decision = (text, action) => [{text, callback_data: 'beta-family:' + action}];
const title = '«Психология в горных лыжах»';

export function createBetaFamily(store, {family, outbox, wake, label, check, accept}) {
  const {one,run,now} = store;
  migrate(store,'beta-family-review-1',`
    CREATE TABLE beta_family_reviews(
      request_id TEXT PRIMARY KEY REFERENCES family_requests(id) ON DELETE CASCADE,
      nonce TEXT NOT NULL UNIQUE, revision TEXT NOT NULL
    ) STRICT;
    DELETE FROM beta_steps WHERE action='child-start' OR action LIKE 'family-%';
    DELETE FROM beta_guest_names;
    CREATE TRIGGER beta_clear_review_name AFTER UPDATE OF status ON outbox
      WHEN NEW.kind='family-review' AND NEW.status IN ('sent','failed','undeliverable','cancelled')
      BEGIN DELETE FROM beta_guest_names WHERE request_id=json_extract(NEW.data,'$.request'); END;
  `);

  function prompt(invite) {
    const role = invite.role === 'parent' ? 'спортсмен' : 'родитель';
    return 'Приглашение на курс ' + title + '\n' + label(invite.id) +
      '\n\nПокупатель — ' + role + '. Сверьте номер приглашения с тем, кто прислал ссылку.' +
      '\n\nПосле принятия покупатель увидит в личной заявке ваши имя и фамилию из Telegram при наличии, Telegram ID и роль для сверки аккаунта.' +
      (invite.role==='parent'?'\n\n'+declaration('Принять приглашение'):'') +
      '\n\n' + disclosure + '\n\nПодробнее';
  }

  function valid(r) {
    if (!r || r.status !== 'pending' || r.expires_at <= now() || r.version !== 1 || r.verified_version != null || r.code_hash) return;
    const invite = family.invitationById(r.invite_id);
    if (!invite || invite.buyer_id === r.account_id || !family.invitationAvailable(invite,r.account_id) ||
        outbox.suppressed(invite.buyer_id) || outbox.suppressed(r.account_id) ||
        !check(invite,r.account_id,r.revision)) return;
    return invite;
  }
  const lookup = 'SELECT r.*,b.nonce,b.revision FROM family_requests r JOIN beta_family_reviews b ON b.request_id=r.id WHERE ';
  const pending = rid => screen(requestLabel(rid)+'\n\nПриглашение принято. Сверьте номер заявки с покупателем лично. Доступ откроется, когда покупатель подтвердит подключение.',
    decision('Отменить заявку','cancel:' + rid), [menu]);

  function submit(id,inviteId,context) {
    const invite = family.invitationById(inviteId);
    const revision = invite && check(invite,id);
    if (!revision || !family.invitationAvailable(invite,id) || outbox.suppressed(id) || outbox.suppressed(invite.buyer_id)) return unavailable();
    const previous = one('SELECT * FROM family_requests WHERE invite_id=? AND account_id=?',invite.id,id);
    if (previous) {
      const row = one(lookup+'r.id=?',previous.id);
      if (!valid(row)) return unavailable();
      const delivery = one('SELECT status FROM outbox WHERE key=?',key(row.id));
      if (!delivery || ['failed','undeliverable','cancelled'].includes(delivery.status))
        return screen('Не удалось передать заявку покупателю. Попросите его открыть бот и прислать новую ссылку.',[menu]);
      return pending(row.id);
    }
    // A forwarded link may receive multiple requests, but never an unbounded stream of alerts.
    if (one('SELECT count(*) n FROM family_requests WHERE invite_id=?',invite.id).n >= 3) return unavailable();
    let rid;
    do { rid=randomUUID(); }
    while (one("SELECT 1 FROM family_requests WHERE invite_id=? AND substr(id,1,8)=?",invite.id,rid.slice(0,8)));
    run("INSERT INTO family_requests(id,invite_id,account_id,code_hash,expires_at,version,status) VALUES(?,?,?,'',?,1,'pending')",
      rid,invite.id,id,invite.expires_at);
    run('INSERT INTO beta_family_reviews VALUES(?,?,?)',rid,randomBytes(12).toString('hex'),revision);
    const name=[context.user.first_name,context.user.last_name].filter(Boolean).join(' ')
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,' ').trim().slice(0,160);
    if (name) run('INSERT INTO beta_guest_names VALUES(?,?)',rid,name);
    outbox.enqueue({key:key(rid),kind:'family-review',recipient:invite.buyer_id,expiresAt:invite.expires_at,data:{request:rid}});
    setImmediate(wake);
    return pending(rid);
  }

  function prepare(job) {
    const rid=job.data.request;
    if (typeof rid !== 'string' || job.key !== key(rid)) return;
    const r=one(lookup+'r.id=?',rid);
    const invite=valid(r);
    if (!invite || invite.buyer_id !== job.recipient) return;
    const name=one('SELECT name FROM beta_guest_names WHERE request_id=?',rid)?.name || 'Имя не указано';
    const role=invite.role==='parent'?'родитель':'спортсмен';
    return {text:'Заявка на курс ' + title + '\n' + label(invite.id) + '\n' + requestLabel(r.id) +
      '\n\nПроверьте аккаунт «' + name + '» (Telegram ID: ' + r.account_id + '). Роль: ' + role + '.' +
      (invite.role==='athlete'?'\n\n'+declaration('Подтвердить'):'') +
      '\n\n' + disclosure +
      '\n\nСверьте номер заявки с участником лично. Если вы не узнаёте аккаунт, отклоните заявку.',
      reply_markup:{inline_keyboard:[decision('Подтвердить','yes:'+r.nonce),decision('Отклонить','no:'+r.nonce)]}};
  }

  function isNotice(id,messageId,action) {
    const match=/^beta-family:(yes|no):([a-f0-9]{24})$/.exec(action);
    if (!match || !Number.isSafeInteger(messageId) || messageId<=0) return false;
    return !!one("SELECT 1 FROM outbox o JOIN beta_family_reviews b ON o.key='family-review:' || b.request_id WHERE o.kind='family-review' AND o.status='sent' AND o.recipient=? AND o.message_id=? AND b.nonce=?",id,messageId,match[2]);
  }
  function act(id,action,messageId) {
    const stale = () => screen('Заявка больше недоступна.',[menu]);
    const [,op,value]=action.split(':');
    if (op === 'cancel') {
      const r=one(lookup+"r.id=? AND r.account_id=? AND r.status='pending'",value,id);
      if (!r) return stale();
      family.closeRequest(r,id);
      return screen('Заявка отменена. Семейная связь не создана.',[menu]);
    }
    if (!isNotice(id,messageId,action)) return stale();
    const r=one(lookup+'b.nonce=?',value);
    const invite=valid(r);
    if (!invite || invite.buyer_id !== id) return stale();
    if (op==='no') {
      family.closeRequest(r,id);
      return screen('Заявка отклонена. Семейная связь не создана.',[menu]);
    }
    const member=family.connectRequest(id,r);
    accept(invite,r.account_id,r.revision);
    return screen(linkedSummary(member.role),[menu]);
  }
  return {prompt,submit,prepare,act,isNotice,unavailable};
}
