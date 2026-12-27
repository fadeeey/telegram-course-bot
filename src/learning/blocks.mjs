import { lessonEmoji } from './config.mjs';
import { machines, rules } from '../architecture/contracts.mjs';
const courseMachine = machines.find(machine => machine.id === 'course');
import { button, course, help, menu, migrate, requireThat, rules as rulesButton, screen } from './ui.mjs';
import { showDate, showRemaining } from './time.mjs';

export function createBlocks(store, { remindersEnabled = false, access, sharing, media = new Map(), profile = () => undefined, enqueue = () => {} }) {
  const { one, run, tx, now } = store;
  const catalogFor = (member) => store.curriculum(member.id).lessons;
  migrate(store, 'blocks-1', `CREATE TABLE block_progress(
    enrollment_id TEXT NOT NULL REFERENCES enrollments(id), block_id TEXT NOT NULL,
    version INTEGER NOT NULL, started_at INTEGER, watched_at INTEGER, homework_status TEXT,
    completed_at INTEGER, opens_at INTEGER, PRIMARY KEY(enrollment_id,block_id)
  ) STRICT;`);
  // Migrate old progress and its unsent notification atomically. Already opened
  // lessons must never become locked again after the clock changes.
  tx(() => {
    if (one("SELECT name FROM learning_migrations WHERE name='blocks-watch-clock-1'")) return;
    const hasOutbox = one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'");
    for (const enrollment of store.all('SELECT * FROM enrollments')) {
      const {lessons, pauseMs} = store.curriculum(enrollment.id);
      for (let i=0; i<lessons.length; i++) {
        const l=lessons[i], p=one('SELECT * FROM block_progress WHERE enrollment_id=? AND block_id=?',enrollment.id,l.id);
        if (!p || p.watched_at==null) {
          if (hasOutbox && lessons[i+1]) run("UPDATE outbox SET status='cancelled' WHERE key=? AND status='pending'",`block-open:${enrollment.id}:${lessons[i+1].id}`);
          continue;
        }
        let completedAt=p.completed_at;
        if (completedAt==null && p.homework_status==='done') {
          // Older events did not carry an enrollment id. Trust an event only when
          // the actor belongs to exactly one enrollment and the last status is done.
          const actors=[...new Set([enrollment.buyer_id,enrollment.athlete_id].filter(x=>x!=null))];
          const events=actors.flatMap(actor => {
            const count=one('SELECT count(*) n FROM enrollments WHERE buyer_id=? OR athlete_id=?',actor,actor).n;
            return count===1 ? store.all("SELECT created_at,data FROM events WHERE type='homework_status' AND account_id=? AND json_extract(data,'$.block_id')=? ORDER BY created_at DESC,rowid DESC",actor,l.id) : [];
          }).sort((a,b)=>b.created_at-a.created_at);
          completedAt=events[0] && JSON.parse(events[0].data).status==='done' && events[0].created_at>=p.watched_at && events[0].created_at<=now() ? events[0].created_at : now();
          run('UPDATE block_progress SET completed_at=? WHERE enrollment_id=? AND block_id=?',completedAt,enrollment.id,l.id);
          store.event('block_completed',enrollment.athlete_id??enrollment.buyer_id,{enrollment_id:enrollment.id,block_id:l.id,version:l.version??1},`block-completed:${enrollment.id}:${l.id}`);
        }
        const next=lessons[i+1];
        if (completedAt==null || !next) {
          if (hasOutbox && next) run("UPDATE outbox SET status='cancelled' WHERE key=? AND status='pending'",`block-open:${enrollment.id}:${next.id}`);
          continue;
        }
        const previousNext=one('SELECT * FROM block_progress WHERE enrollment_id=? AND block_id=?',enrollment.id,next.id);
        let due=rules.find(rule=>rule.id==='next-opening').evaluate({watchedAt:p.watched_at,completedAt,pauseMs});
        if (previousNext?.opens_at!=null && previousNext.opens_at<=now()) due=Math.min(due,previousNext.opens_at);
        if (previousNext?.started_at!=null) due=Math.min(due,now());
        run('INSERT OR IGNORE INTO block_progress(enrollment_id,block_id,version) VALUES(?,?,?)',enrollment.id,next.id,next.version??1);
        run('UPDATE block_progress SET opens_at=? WHERE enrollment_id=? AND block_id=?',due,enrollment.id,next.id);
        if (hasOutbox) {
          const key=`block-open:${enrollment.id}:${next.id}`;
          if (previousNext?.started_at!=null || previousNext?.completed_at!=null) run("UPDATE outbox SET status='cancelled' WHERE key=? AND status='pending'",key);
          else run("UPDATE outbox SET due_at=? WHERE key=? AND status='pending'",due,key);
          if (previousNext?.started_at==null && previousNext?.completed_at==null && !one('SELECT 1 FROM outbox WHERE key=?',key)) {
            const result=enqueue({key,recipient:enrollment.athlete_id??enrollment.buyer_id,kind:'block-open',dueAt:due,data:{enrollment_id:enrollment.id,block_id:next.id}});
            requireThat(!result?.then,'Очередь должна сохраняться синхронно.');
          }
        }
      }
    }
    run("INSERT INTO learning_migrations VALUES ('blocks-watch-clock-1')");
  });
  const member = id => { const a=access(id);requireThat(a && a.role!=='locked','Курс недоступен. Обратитесь за помощью.');return a; };
  const editable = id => { const a=member(id);requireThat(['shared','athlete'].includes(a.role),'Родительская библиотека доступна только для чтения.');return a; };
  const lessonFor = (member,blockId) => {const l=catalogFor(member).find(l=>l.id===blockId);requireThat(l,'Блок не найден. Откройте актуальный список.');return l;};
  const row = (eid,bid) => one('SELECT * FROM block_progress WHERE enrollment_id=? AND block_id=?',eid,bid);
  function stepsFor(a){const lessons=catalogFor(a);
    const parent=a.role==='parent';
    if (a.role==='locked' || (parent && !sharing?.canView(a.buyer_role==='parent'?a.buyer_id:a.parent_id)))
      return lessons.map(({id,title})=>({id,title,state:'library'}));
    return lessons.map((l,index)=>{
    const p=row(a.id,l.id)??{};const prev=index?row(a.id,lessons[index-1].id):null;
    const state=courseMachine.select({progress:p,previous:prev,index,now:now()});
    if(parent) return {id:l.id,title:l.title,state:['completed','locked'].includes(state)?state:'available',
      homework_status:p.homework_status,opens_at:state==='locked'?p.opens_at:null};
    return {...p,id:l.id,title:l.title,opens_at:p.opens_at??null,state};
  });}
  function overview(id){const a=access(id);if(!a)return;const steps=stepsFor(a);
    if(steps[0]?.state==='library')return {enrollment_id:a.id,role:a.role,status:a.role==='locked'?'locked':'library',steps};
    const current=steps.find(s=>s.state!=='completed');return {enrollment_id:a.id,role:a.role,status:a.role==='locked'?'locked':!current?'completed':current.state==='locked'?'pause':'active',current:current?.id??null,opens_at:current?.opens_at??null,completed:steps.filter(s=>s.state==='completed').length,steps};}
  function progress(id,bid){const a=member(id);lessonFor(a,bid);return stepsFor(a).find(s=>s.id===bid);}
  function available(id,bid,write=false){const a=write?editable(id):member(id);const l=lessonFor(a,bid);const p=stepsFor(a).find(s=>s.id===bid);requireThat(a.role==='parent' || p.state!=='locked','Блок пока закрыт. Сначала завершите предыдущий и дождитесь даты открытия.');return {a,l,p};}
  function transition(operation,p,message) { const result=courseMachine.transition(operation,p); requireThat(result.allowed,message); return result.transition; }
  function record(id,t,bid,effects=t.effects) { store.event('architecture_transition',id,{machineId:'course',transitionId:t.id,ruleIds:t.ruleIds,effects,blockId:bid}); }
  function ensure(a,l){run('INSERT OR IGNORE INTO block_progress(enrollment_id,block_id,version) VALUES(?,?,?)',a.id,l.id,l.version??1);}
  function open(id,bid){return tx(()=>{const {a,l,p}=available(id,bid);const t=transition('open',p,'Блок пока закрыт.');requireThat(media.has(l.clip),'Видео временно недоступно. Попробуйте позже.');if(a.role!=='parent'){ensure(a,l);run('UPDATE block_progress SET started_at=COALESCE(started_at,?) WHERE enrollment_id=? AND block_id=?',now(),a.id,bid);if(p.started_at==null)record(id,t,bid);}return {clip:l.clip,lesson:l,progress:progress(id,bid)};});}
  function watch(id,bid){return tx(()=>{const {a,p}=available(id,bid,true);const t=transition('watch',p,'Сначала откройте видео блока.');run('UPDATE block_progress SET watched_at=COALESCE(watched_at,?) WHERE enrollment_id=? AND block_id=?',now(),a.id,bid);if(p.watched_at==null)record(id,t,bid);return progress(id,bid);});}
  function complete(id,a,l,p) {
    const t=transition('finish',p,'Сначала подтвердите просмотр и выполнение задания.');
    const completedAt=now();
    run('UPDATE block_progress SET completed_at=? WHERE enrollment_id=? AND block_id=?',completedAt,a.id,l.id);
    const {lessons,pauseMs}=store.curriculum(a.id);const next=lessons[lessons.findIndex(x=>x.id===l.id)+1];
    if(next){ensure(a,next);const opensAt=rules.find(rule=>rule.id==='next-opening').evaluate({watchedAt:p.watched_at,completedAt,pauseMs});run('UPDATE block_progress SET opens_at=? WHERE enrollment_id=? AND block_id=?',opensAt,a.id,next.id);const result=enqueue({key:`block-open:${a.id}:${next.id}`,recipient:a.athlete_id??a.buyer_id,kind:'block-open',dueAt:opensAt,data:{enrollment_id:a.id,block_id:next.id}});requireThat(!result?.then,'Очередь должна сохраняться синхронно.');}
    store.event('block_completed',id,{enrollment_id:a.id,block_id:l.id,version:l.version??1},`block-completed:${a.id}:${l.id}`);record(id,t,l.id,next?t.effects:['complete-block']);
  }
  function homework(id,bid,status){return tx(()=>{const {a,l,p}=available(id,bid,true);const t=transition('homework',p,'Сначала посмотрите видео и подтвердите просмотр.');requireThat(['done','later','partial','difficulty'].includes(status),'Выберите состояние задания кнопкой.');if(p.completed_at==null && p.homework_status!==status){run('UPDATE block_progress SET homework_status=? WHERE enrollment_id=? AND block_id=?',status,a.id,bid);store.event('homework_status',id,{block_id:bid,status});record(id,t,bid);}if(status==='done' && p.completed_at==null)complete(id,a,l,{...p,homework_status:'done'});return progress(id,bid);});}
  function finish(id,bid){return tx(()=>{const {a,p,l}=available(id,bid,true);if(p.completed_at==null)complete(id,a,l,p);return progress(id,bid);});}
  const footer=()=>[[button('← Назад','blocks'),menu],[help]];
  function neighbours(id,bid,target='block'){const a=member(id),steps=overview(id).steps,index=steps.findIndex(s=>s.id===bid);return [
    index>0 && (a.role==='parent'||steps[index-1].state!=='locked') && button('← Предыдущий блок',`${target}:${steps[index-1].id}`),
    index+1<steps.length && (a.role==='parent'||steps[index+1].state!=='locked') && button('Следующий блок →',`${target}:${steps[index+1].id}`)
  ].filter(Boolean);}
  const notesRow = bid => media.get('notes-' + bid)?.type === 'document'
    ? [button('📄 Скачать конспект', `notes:${bid}`)] : [];
  function card(id,bid){const a=member(id),lessons=catalogFor(a),l=lessonFor(a,bid),p=progress(id,bid);if(p.state==='locked'&&a.role!=='parent'){
    const state=overview(id),nearest=state.steps.find(s=>s.state!=='completed'),availableStep=state.steps.find(s=>s.state!=='locked'&&s.id!==bid);
    return screen(`🔒 ${l.title} · закрыт\n\n`+(nearest?.id===bid && p.opens_at!=null?`Откроется ${showDate(p.opens_at,profile(a.id)?.zone??store.config.zone)}. Осталось ${showRemaining(p.opens_at-now())}.`:`Сначала завершите ${nearest?.title??'предыдущий блок'}.`),...(availableStep?[[button('Перейти к доступному блоку',`block:${availableStep.id}`)]]:[]),[button('← Назад','blocks')]);
  }
    const assignmentOpen=a.role!=='parent'&&p.watched_at!=null&&p.completed_at==null&&p.homework_status!=='done';
    const rows=[];
    if(assignmentOpen)rows.push([button('Продолжить задание',`homework:${bid}`,'primary')]);
    rows.push([button(p.watched_at!=null?'▶️ Пересмотреть видео':'▶️ Смотреть видео',`video:${bid}`,assignmentOpen?undefined:'primary')]);
    rows.push(notesRow(bid));
    if(!assignmentOpen&&(a.role==='parent'||p.watched_at!=null))rows.push([button('📝 Открыть задание',`homework:${bid}`)]);
    const statusText={done:'Выполнил',later:'Позже',partial:'Частично',difficulty:'Возникла сложность'};
    const stage=a.role==='parent'?'':p.completed_at!=null?'\n\nБлок завершён.':p.watched_at!=null?`\n\nВидео просмотрено. Задание: ${statusText[p.homework_status]??'ещё не отмечено'}.`:p.started_at!=null?'\n\nВидео открыто. Подтвердите просмотр, чтобы перейти к заданию.':'';
    return screen(`${lessonEmoji(l.id)} ${l.title} · ${l.topic}\n\n${l.summary}${stage}${a.role==='parent'?'\n\nБиблиотека родителя. Действия не меняют прогресс.':''}`,...rows,neighbours(id,bid),...footer(a));
  }
  function assignment(id,bid){const {a,l,p}=available(id,bid);requireThat(a.role==='parent'||p.watched_at!=null,'Сначала подтвердите просмотр видео.');const statusText={done:'Выполнил',later:'Позже',partial:'Частично',difficulty:'Возникла сложность'};const stage=a.role==='parent'?'':`\n\nВидео просмотрено. Задание: ${statusText[p.homework_status]??'ещё не отмечено'}.`;return screen(`📝 ${l.title} · домашнее задание\n\n${l.practice}${stage}`,...(a.role==='parent'||p.completed_at!=null?[]:[[button('Выполнил',`hw:${bid}:done`,'success'),button('Продолжу позже',`hw:${bid}:later`)]]),[button('Нужна помощь',`support-homework:${bid}`)],...navigation(id,bid),[button('← Назад',`block:${bid}`)]);}
  function navigation(id,bid){const row=neighbours(id,bid,'video');return row.length?[row]:[];}
  function handle({id,action,clear}){
    const a=access(id);if((action==='course'||action==='start')&&!a)return;
    if(['course','start'].includes(action)){
      if(a.role==='locked')return screen('Привязка отозвана. Для восстановления доступа обратитесь в поддержку.',[help,menu]);
      clear?.();
      const state=overview(id),lessons=catalogFor(a),rows=[];if(a.role==='athlete'&&!a.reviewed)rows.push([button('Проверить профиль и расписание','profile'),button('Всё верно','family-reviewed')]);
      rows.push([button(a.role==='parent'||state.status==='completed'||state.status==='pause'?'📚 Блоки курса':'▶️ Продолжить',a.role==='parent'||state.status==='completed'||state.status==='pause'?'blocks':`block:${state.current}`,'primary')]);
      if(state.status==='library')return screen('Главная\n\nБиблиотека родителя. Доступны все материалы курса. Сводка и уведомления о прогрессе закрыты.',...rows,[button('⚙️ Настройки','settings'),help]);
      const current=state.steps.find(s=>s.id===state.current);
      const remaining=state.status==='pause'&&state.opens_at!=null?(a.role==='parent'?'\nДля спортсмена следующий блок откроется ':'\nСледующий блок откроется ')+showDate(state.opens_at,profile(a.id)?.zone??store.config.zone)+'. Осталось '+showRemaining(state.opens_at-now())+'.':current?.watched_at!=null && a.role!=='parent'?'\nПосле выполнения задания следующий блок откроется не раньше '+showDate(current.watched_at+store.curriculum(a.id).pauseMs,profile(a.id)?.zone??store.config.zone)+'.':'';
      const statuses={done:'выполнено',later:'позже',partial:'частично',difficulty:'есть сложность'};
      const assignmentSummary=a.role==='parent'?'\n\nЗадания:\n'+state.steps.map((step,i)=>`${i+1}. ${step.title}: ${statuses[step.homework_status]??'не отмечено'}`).join('\n'):'';
      const parentSummary=(current?`\nТекущий блок: ${state.steps.indexOf(current)+1}. ${current.title}.`:'\nКурс завершён. Все материалы остаются доступны.');
      return screen(`Главная\n\nЗавершено блоков: ${state.completed} из ${lessons.length}.`+parentSummary+remaining+assignmentSummary+(a.role==='parent'?'\nСводка доступна только для просмотра.':'')+(remindersEnabled && a.role==='athlete' && !a.reviewed?'\n\nУчебные уведомления включены по умолчанию. Их можно настроить или выключить в настройках.':''),...rows,...(rows.some(row=>row.some(b=>b.callback_data==='blocks'))?[]:[[button('📚 Блоки курса','blocks')]]),[button('⚙️ Настройки','settings'),help]);
    }
    if(action==='blocks'){const memberView=member(id);return screen('Блоки курса',...overview(id).steps.map(s=>[button(`${s.state==='locked'&&memberView.role!=='parent'?'🔒 ':s.state==='completed'?'✓ ':''}${s.title}`,`block:${s.id}`)]),[button('← Назад','course')],[help]);}
    const [op,bid,status]=action.split(':');if(!['block','video','watch','homework','hw','finish','notes'].includes(op))return;
    if(op==='block')return card(id,bid);
    if(op==='video'){const memberView=member(id),opened=open(id,bid);return {...screen(`🎬 ${opened.lesson.title} · ${opened.lesson.topic}`,...(memberView.role==='parent'?[]:[[opened.progress.watched_at!=null?button('К заданию',`homework:${bid}`,'primary'):button('Я посмотрел',`watch:${bid}`,'success')]]),notesRow(bid),...navigation(id,bid),[button('← Назад',`block:${bid}`)],[menu],[help]),clip:opened.clip,restricted:true};}
    if (op === 'notes') {
      const { l } = available(id, bid);
      const documentClip = 'notes-' + bid;
      requireThat(media.get(documentClip)?.type === 'document', 'Конспект временно недоступен.');
      return { documentClip, text: '📄 ' + l.title + ' · конспект' };
    }
    if(op==='watch'){watch(id,bid);return assignment(id,bid);}
    if(op==='homework')return assignment(id,bid);
    if(op==='hw'){homework(id,bid,status);if(status==='done') return completionView(id,bid,a);return screen(status==='difficulty'?'Можно выбрать меньший шаг, вернуться к заданию или обратиться за помощью.':'Можно вернуться к заданию в своём темпе. Частичное выполнение не завершает блок.',[button('Вернуться к заданию',`homework:${bid}`)],[button('Нужна помощь',`support-homework:${bid}`),course]);}
    finish(id,bid);return completionView(id,bid,a);
  }
  function completionView(id,bid,a){const state=overview(id),next=state.steps.find(s=>s.id===state.current);
    const nextMessage=next?(next.state==='locked'&&next.opens_at!=null?`${next.title} откроется ${showDate(next.opens_at,profile(a.id)?.zone??store.config.zone)}. Осталось ${showRemaining(next.opens_at-now())}.`:`${next.title} доступен.`):'Курс завершён. Все материалы остаются доступны.';
    return screen(`Блок завершён.\n\n${nextMessage}`,[button('К списку блоков','blocks','primary')],[button('Открыть завершённый блок',`block:${bid}`)], [menu]);
  }
  return {handle,overview,progress,open,watch,homework,finish};
}
