import { randomUUID } from 'node:crypto';
import { addDays, day, instant, local, parseTime, showTime } from './time.mjs';
import { button, migrate, requireThat, screen } from './ui.mjs';

const labels = { open:'Новый блок', complete:'Завершение блока', inactive:'7 дней без активности', weekly:'Еженедельный отчёт', course:'Завершение курса' };

export function createParentNotifications(store, { family, profiles, outbox, quietUntil, username }) {
  migrate(store, 'parent-notifications-1', `CREATE TABLE parent_notification_preferences (
    account_id INTEGER NOT NULL, enrollment_id TEXT NOT NULL, link_event TEXT NOT NULL, baseline INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, disabled TEXT NOT NULL DEFAULT '[]',
    quiet_start INTEGER NOT NULL, quiet_end INTEGER NOT NULL, PRIMARY KEY(account_id,enrollment_id)
  ) STRICT;`);
  migrate(store, 'parent-notification-events-1', `CREATE TABLE parent_notification_events (
    id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, enrollment_id TEXT NOT NULL, link_event TEXT NOT NULL,
    kind TEXT NOT NULL, occurred_at INTEGER NOT NULL, state TEXT NOT NULL
  ) STRICT; CREATE INDEX parent_notification_pending ON parent_notification_events(account_id,enrollment_id,link_event,state);`);
  const linkFor = enrollment => store.one("SELECT id,created_at FROM events WHERE type='family_connected' AND json_extract(data,'$.enrollment_id')=? ORDER BY rowid DESC LIMIT 1", enrollment);
  function access(id) {
    const a=family.access(id);
    if (a?.role!=='parent' || !family.activeEnrollment(a.id)) return;
    const link=linkFor(a.id);
    const athlete=a.buyer_role==='athlete'?a.buyer_id:a.athlete_id;
    if (!link || athlete==null || family.access(athlete)?.role!=='athlete' || family.access(athlete)?.id!==a.id) return;
    return {a,link,athlete};
  }
  function preferences(id, member=access(id)) {
    requireThat(member, 'Уведомления доступны подключённому родителю.');
    const {a,link}=member;
    store.run(`INSERT INTO parent_notification_preferences VALUES (?,?,?,?,1,'[]',?,?)
      ON CONFLICT(account_id,enrollment_id) DO UPDATE SET baseline=CASE WHEN link_event<>excluded.link_event THEN excluded.baseline ELSE baseline END,link_event=excluded.link_event`,
      id,a.id,link.id,store.now(),store.config.quietStart,store.config.quietEnd);
    return store.one('SELECT * FROM parent_notification_preferences WHERE account_id=? AND enrollment_id=?',id,a.id);
  }
  function types(member,p,now) {
    const {a,athlete}=member, zone=profiles.profile(a.id).zone;
    const here=local(now,zone), start=Math.max(p.baseline,instant(here.date,0,zone));
    const disabled=new Set(JSON.parse(p.disabled));
    const lessons=store.curriculum(a.id).lessons;
    const last=store.one(`SELECT max(created_at) at FROM events WHERE account_id=? AND created_at>? AND created_at<=? AND
      (type IN ('homework_status','habit_check','block_completed') OR (type='architecture_transition' AND json_extract(data,'$.machineId')='course'))`,athlete,p.baseline,now)?.at ?? p.baseline;
    const anniversary = timestamp => now>=timestamp+7*day && local(now,zone).date===local(timestamp+Math.floor((now-timestamp)/(7*day))*7*day,zone).date;
    const result=[];
    if(anniversary(last) && !disabled.has('inactive')) result.push('inactive');
    if(anniversary(p.baseline) && !disabled.has('weekly')) result.push('weekly');
    return result;
  }
  function capture(id,member,p) {
    const {a,athlete,link}=member, now=store.now(), disabled=new Set(JSON.parse(p.disabled));
    const lessons=store.curriculum(a.id).lessons;
    function add(eventId,kind,at) {
      const state=p.enabled && !disabled.has(kind) ? 'pending' : 'discarded';
      store.run('INSERT OR IGNORE INTO parent_notification_events VALUES (?,?,?,?,?,?,?)',
        `${id}:${link.id}:${eventId}`,id,a.id,link.id,kind,at,state);
    }
    for (const e of store.all(`SELECT id,created_at,data FROM events WHERE type='block_completed' AND account_id=?
      AND created_at>? AND created_at<=? AND json_extract(data,'$.enrollment_id')=?`,athlete,p.baseline,now,a.id)) {
      const final=JSON.parse(e.data).block_id===lessons.at(-1)?.id;
      add('completed:'+e.id,final && !disabled.has('course')?'course':'complete',e.created_at);
    }
    for (let i=1;i<lessons.length;i++) {
      const row=store.one(`SELECT p.opens_at FROM block_progress p WHERE p.enrollment_id=? AND p.block_id=? AND p.opens_at>? AND p.opens_at<=?
        AND EXISTS(SELECT 1 FROM events e WHERE e.type='block_completed' AND e.account_id=? AND json_extract(e.data,'$.enrollment_id')=? AND json_extract(e.data,'$.block_id')=?)`,a.id,lessons[i].id,p.baseline,now,athlete,a.id,lessons[i-1].id);
      if(row) add('open:'+lessons[i].id+':'+row.opens_at,'open',row.opens_at);
    }
  }
  function reconcile(id,member) {
    store.run(`UPDATE parent_notification_events SET state='delivered' WHERE account_id=? AND enrollment_id=? AND link_event=? AND state='pending'
      AND id IN (SELECT value FROM outbox o, json_each(o.data,'$.event_ids') WHERE o.kind='parent-progress' AND o.recipient=? AND o.status IN ('sent','uncertain'))`,
      id,member.a.id,member.link.id,id);
  }
  function pending(id,member) {
    return store.all("SELECT * FROM parent_notification_events WHERE account_id=? AND enrollment_id=? AND link_event=? AND state='pending' ORDER BY occurred_at,id",id,member.a.id,member.link.id);
  }
  function planProgress(id,member,p) {
    capture(id,member,p); reconcile(id,member);
    if (!p.enabled) return;
    const rows=pending(id,member); if(!rows.length) return;
    const running=store.one("SELECT 1 FROM outbox WHERE kind='parent-progress' AND recipient=? AND status IN ('pending','leased') AND json_extract(data,'$.link_event')=?",id,member.link.id);
    if(running) return;
    outbox.enqueue({key:'parent-progress:'+randomUUID(),recipient:id,kind:'parent-progress',dueAt:store.now(),
      data:{enrollment_id:member.a.id,link_event:member.link.id}});
  }
  function plan() {
    const now=store.now();
    for (const {id} of store.all('SELECT id FROM accounts WHERE deleted_at IS NULL')) {
      const member=access(id); if(!member || outbox.blocked(id) || outbox.suppressed(id)) continue;
      const p=preferences(id,member); planProgress(id,member,p); if(!p.enabled || pending(id,member).length || !types(member,p,now).length) continue;
      const zone=profiles.profile(member.a.id).zone, date=local(now,zone).date;
      const due=Math.max(now,instant(date,store.config.reminderHour,zone));
      outbox.enqueue({key:`parent-report:${id}:${member.a.id}:${member.link.id}:${date}`,recipient:id,kind:'parent-report',dueAt:due,
        expiresAt:instant(addDays(date,1),0,zone),data:{enrollment_id:member.a.id,link_event:member.link.id,date}});
    }
  }
  function preparation(job) {
    if(!['parent-report','parent-progress'].includes(job.kind)) return;
    const now=store.now(), member=access(job.recipient);
    if(!member || member.a.id!==job.data.enrollment_id || member.link.id!==job.data.link_event || outbox.suppressed(job.recipient)) return;
    const p=preferences(job.recipient,member), zone=profiles.profile(member.a.id).zone, here=local(now,zone);
    if(!p.enabled || (job.kind==='parent-report' && here.date!==job.data.date)) return;
    const today=instant(here.date,0,zone),week=instant(addDays(here.date,-6),0,zone);
    const limits=store.one("SELECT count(*) weekly, sum(sent_at>=?) today FROM outbox WHERE recipient=? AND priority>=3 AND status='sent' AND sent_at>=?",today,job.recipient,week);
    if(limits.today || limits.weekly>=Math.min(3,store.config.maxWeeklyReminders)) {
      if(job.kind==='parent-report') return;
      let due=limits.today ? instant(addDays(here.date,1),0,zone) : now;
      if(limits.weekly>=Math.min(3,store.config.maxWeeklyReminders)) {
        const sent=store.all("SELECT sent_at FROM outbox WHERE recipient=? AND priority>=3 AND status='sent' AND sent_at>=? ORDER BY sent_at DESC",job.recipient,week);
        const at=sent[Math.min(3,store.config.maxWeeklyReminders)-1].sent_at;
        due=Math.max(due,instant(addDays(local(at,zone).date,7),0,zone));
      }
      return {dueAt:quietUntil(due,zone,p)};
    }
    if(job.kind==='parent-progress' && quietUntil(now,zone,p)>now) return {dueAt:quietUntil(now,zone,p)};
    const rows=job.kind==='parent-progress'?pending(job.recipient,member):[];
    const items=job.kind==='parent-progress'?[...new Set([...rows.map(row=>row.kind),...types(member,p,now)])]:types(member,p,now);
    if(!items.length) return;
    if(items.includes('course')) {const i=items.indexOf('complete');if(i>=0)items.splice(i,1);}
    if(job.kind==='parent-progress') store.run("UPDATE outbox SET data=? WHERE key=? AND status='leased'",JSON.stringify({...job.data,event_ids:rows.map(row=>row.id)}),job.key);
    const lines={open:'Открыт новый блок.',complete:'Спортсмен завершил блок.',inactive:'Спортсмен не проявлял активности 7 дней.',weekly:'Еженедельный отчёт: завершено блоков '+store.one('SELECT count(*) n FROM block_progress WHERE enrollment_id=? AND completed_at IS NOT NULL',member.a.id).n+' из '+store.curriculum(member.a.id).lessons.length+'.',course:'Спортсмен завершил курс.'};
    return {dueAt:quietUntil(now,zone,p),text:items.map(x=>lines[x]).join('\n'),reply_markup:username?{inline_keyboard:[[{text:'📊 Открыть прогресс',url:'https://t.me/'+username+'?start=go_course'}]]}:undefined};
  }
  function handle({id,action,input,form,begin,clear}) {
    if(action!=='parent-notifications' && !action.startsWith('parent-pref:') && !(action==='input' && form?.kind==='parent-pref:quiet')) return;
    const member=access(id),p=preferences(id,member),disabled=new Set(JSON.parse(p.disabled));
    const [,op,key]=action.split(':');
    if(op==='toggle' || op==='type') { capture(id,member,p); reconcile(id,member); }
    if(op==='toggle') store.run('UPDATE parent_notification_preferences SET enabled=? WHERE account_id=? AND enrollment_id=?',Number(!p.enabled),id,member.a.id);
    if(op==='type' && Object.hasOwn(labels,key)) {if(disabled.has(key))disabled.delete(key);else disabled.add(key);store.run('UPDATE parent_notification_preferences SET disabled=? WHERE account_id=? AND enrollment_id=?',JSON.stringify([...disabled]),id,member.a.id);}
    if(op==='toggle' && p.enabled) store.run("UPDATE parent_notification_events SET state='discarded' WHERE account_id=? AND enrollment_id=? AND link_event=? AND state='pending'",id,member.a.id,member.link.id);
    if(op==='type' && disabled.has(key)) store.run("UPDATE parent_notification_events SET state='discarded' WHERE account_id=? AND enrollment_id=? AND link_event=? AND kind=? AND state='pending'",id,member.a.id,member.link.id,key);
    if(op==='quiet'){begin('parent-pref:quiet');return screen('Введите начало и конец тихих часов. Чтобы разрешить напоминания до 22:00 включительно, введите 22:01–09:00.',[button('Назад','parent-notifications')]);}
    if(action==='input') {const parts=(input??'').split(/\s*[-–—]\s*/);const [from,to]=parts.map(parseTime);requireThat(parts.length===2 && from!==undefined && to!==undefined,'Укажите интервал в формате 22:01–09:00.');store.run('UPDATE parent_notification_preferences SET quiet_start=?,quiet_end=? WHERE account_id=? AND enrollment_id=?',from,to,id,member.a.id);clear();}
    if(action==='parent-notifications' && form?.kind==='parent-pref:quiet') clear();
    const current=preferences(id,member),off=new Set(JSON.parse(current.disabled));
    return screen('Уведомления родителю: '+(current.enabled?'включены':'выключены')+'\nТихие часы '+showTime(current.quiet_start)+'–'+showTime(current.quiet_end)+'\nНе чаще одного раза в день и трёх раз в неделю.',
      [button(current.enabled?'Выключить все':'Включить все','parent-pref:toggle')],
      ...Object.entries(labels).map(([key,label])=>[button((off.has(key)?'○ ':'● ')+label,'parent-pref:type:'+key)]),
      [button('🌙 Тихие часы','parent-pref:quiet')],[button('← Назад','settings')]);
  }
  return {plan,preparation,handle,preferences};
}
