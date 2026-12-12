// Shared, executable domain decisions; projections and UI use these same functions.
export const rules = [
  { id: 'purchase-eligibility', evaluate: ({ deleted, family, owned }) => deleted ? 'deleted' : family ? 'family' : owned ? 'owned' : 'available' },
  { id: 'next-opening', evaluate: ({ watchedAt, completedAt, pauseMs }) => Math.max((watchedAt ?? completedAt) + pauseMs, completedAt) },
];
const relations = [
  {from:'navigation',to:'identity',relation:'Передаёт команды приложению',source:'src/learning/dialog.mjs'},
  {from:'navigation',to:'course',relation:'Открывает курс и его действия',source:'src/learning/blocks.mjs'},
  {from:'purchase',to:'family',relation:'Оплата создаёт участие и доступ',source:'src/learning/store.mjs'},
  {from:'family',to:'course',relation:'Роль и доступ ограничивают действия в курсе',source:'src/learning/blocks.mjs'},
  {from:'course',to:'habits',relation:'Просмотр блока открывает привычку',source:'src/learning/reminders.mjs'},
  {from:'habits',to:'reminders',relation:'Активные привычки создают задачи напоминаний',source:'src/learning/reminders.mjs'},
  {from:'course',to:'reminders',relation:'Прогресс создаёт задачи уведомлений',source:'src/learning/reminders.mjs'},
  {from:'profile',to:'reminders',relation:'Часовой пояс и расписание определяют время напоминаний',source:'src/learning/reminders.mjs'},
  {from:'reminders',to:'delivery',relation:'Ставит уведомления в очередь',source:'src/learning/reminders.mjs'},
  {from:'support',to:'delivery',relation:'Ставит ответы в очередь',source:'src/learning/support.mjs'},
];
export const subsystems = ['navigation','identity','purchase','family','course','habits','profile','reminders','support','delivery']
  .map(id => ({id, links: relations.filter(link => link.to === id)}));
export const events = ['start','habit_check','registration','checkout','payment','family_connected','block_completed','profile_updated','reminder_planned','ticket_created','delivered'].map(id => ({id}));
import { screenContracts } from './screen-contracts.mjs';
export { screenContracts as screens };
const definitions = [
  ['navigation','idle','opened','start'], ['habits','inactive','active','habit_check'],
  ['identity','unseen','registered','registration'], ['purchase','available','paid','payment'],
  ['family','unlinked','linked','family_connected'], ['course','active','progressed','block_completed'],
  ['profile','initial','updated','profile_updated'], ['reminders','idle','planned','reminder_planned'],
  ['support','idle','open','ticket_created'], ['delivery','pending','sent','delivered'],
];
export const machines = definitions.map(([id, initial, end, eventId]) => ({id, subsystemId:id, initial, mode:'observed',
  states:[{id:initial},{id:end,terminal:true}], transitions:[{id:id+'-'+eventId,from:initial,to:end,eventId,ruleIds:[],effects:[]}]}));
// Persisted order lifecycle. Authorization and provider verification remain in their existing handlers.
const purchaseMachine = machines.find(machine => machine.id === 'purchase');
Object.assign(purchaseMachine, {
  mode:'executable', initial:'pending',
  states:[{id:'pending',waitingFor:'payment or expiration'}, {id:'paid',waitingFor:'provider reconciliation'},
    {id:'expired',waitingFor:'provider reconciliation'}, ...['cancelled','refunded'].map(id=>({id,terminal:true}))],
  transitions:[['pending','paid','payment'],['pending','cancelled','cancel'],['pending','expired','expiry'],['expired','paid','late_payment'],['paid','refunded','refund']]
    .map(([from,to,event])=>({id:`purchase-${event}`,from,to,eventId:`purchase_${event}`,ruleIds:[],effects:[`set-status:${to}`]})),
  transition(from,to) { return this.transitions.find(t=>t.from===from && t.to===to); },
});
for (const transition of purchaseMachine.transitions) events.push({id:transition.eventId});
// An invite expires logically; expiration does not rewrite its persisted status.
const familyMachine = machines.find(machine=>machine.id==='family');
Object.assign(familyMachine, {mode:'executable', initial:'open',
  states:[{id:'open',waitingFor:'confirmation, revocation or expiry'}, {id:'closed',waitingFor:'repair'},
    {id:'revoked',waitingFor:'repair or a new invite'}, {id:'expired',terminal:true}, {id:'exhausted',terminal:true}],
  transitions:[
    ['open','closed','confirm'], ['open','revoked','revoke'], ['closed','revoked','repair'],
    ['revoked','closed','close'], ['open','expired','expiry'], ['open','exhausted','attempt_limit'],
  ].map(([from,to,event])=>({id:`family-invite-${event}`,from,to,eventId:`family_invite_${event}`,
    ruleIds:[],effects:to==='expired'||to==='exhausted'?[]:[`set-status:${to}`],
    ...(['expired','exhausted'].includes(to)?{mode:'observed'}:{})})),
  transition(from,to) { return this.transitions.find(t=>t.from===from && t.to===to); },
  isLive(invite,now) { return invite?.status==='open' && invite.expires_at>now && invite.attempts<5; },
});
const requestMachine = {id:'family-request',subsystemId:'family',mode:'executable',initial:'pending',
  states:[{id:'pending',waitingFor:'code verification and confirmation'}, {id:'accepted',waitingFor:'repair'}, {id:'closed',terminal:true}],
  transitions:[['pending','accepted','confirm'],['pending','closed','close'],['accepted','closed','repair'],['pending','pending','reissue'],['pending','pending','verify']]
    .map(([from,to,event])=>({id:`family-request-${event}`,from,to,eventId:`family_request_${event}`,ruleIds:[],effects:[`set-status:${to}`]})),
  transition(from,to) {return this.transitions.find(t=>t.from===from && t.to===to);},
};
machines.push(requestMachine);
// Forms are transient and share a storage slot; their expiry is checked on read and by cleanup.
const formMachine = {id:'forms',subsystemId:'navigation',mode:'observed',initial:'idle',
  states:[{id:'idle'}, {id:'collecting',waitingFor:'input or expiry'}, {id:'submitted',terminal:true},
    {id:'cancelled',terminal:true}, {id:'expired',terminal:true}],
  transitions:[['idle','collecting','begin'],['collecting','collecting','retry'],['collecting','submitted','submit'],
    ['collecting','cancelled','cancel'],['collecting','expired','expiry']]
    .map(([from,to,event])=>({id:`forms-${event}`,from,to,eventId:`forms_${event}`,ruleIds:[],effects:[]})),
};
machines.push(formMachine);
for (const machine of [familyMachine,requestMachine,formMachine]) for (const transition of machine.transitions) events.push({id:transition.eventId});
// Course state is derived directly from persisted progress and the injected clock.
const courseMachine = machines.find(machine => machine.id === 'course');
Object.assign(courseMachine, {
  mode: 'executable', initial: 'locked',
  states: ['locked','available','started','watched','homework','completed'].map(id => ({id, ...(id==='locked'?{waitingFor:'first block or 168-hour opening'}:{}), ...(id==='completed'?{terminal:true}:{})})),
  transitions: [
    {id:'course-open',from:'available',to:'started',eventId:'block_opened',ruleIds:[],effects:['start-progress']},
    {id:'course-watch',from:'started',to:'watched',eventId:'block_watched',ruleIds:['course-started'],effects:['record-watch']},
    {id:'course-homework',from:'watched',to:'homework',eventId:'homework_status',ruleIds:['course-watched'],effects:['record-homework']},
    {id:'course-finish',from:'homework',to:'completed',eventId:'block_completed',ruleIds:['course-ready'],effects:['complete-block','schedule-next']},
    {id:'course-opening',from:'locked',to:'available',eventId:'opening_reached',ruleIds:['next-opening'],effects:[]},
  ],
  transition(operation, progress) {
    const transition = this.transitions.find(item => item.id === 'course-' + operation);
    if (!transition) throw new Error('Unknown course transition');
    const allowed = transition.ruleIds.every(id => rules.find(rule => rule.id === id).evaluate(progress));
    return { transition, allowed };
  },
  select({progress, previous, index, now}) {
    const unlocked = !index || (previous?.completed_at != null && progress.opens_at != null && now >= progress.opens_at);
    return progress.completed_at != null ? 'completed' : !unlocked ? 'locked' : progress.homework_status ? 'homework' :
      progress.watched_at != null ? 'watched' : progress.started_at != null ? 'started' : 'available';
  },
});
for (const [id, evaluate] of [
  ['course-started', p => p.started_at != null],
  ['course-watched', p => p.watched_at != null],
  ['course-ready', p => p.watched_at != null && p.homework_status === 'done'],
]) rules.push({id, evaluate});
// Delivery state changes are shared with the outbox; authorization for reconciliation remains in the caller.
const deliveryMachine = machines.find(machine => machine.id === 'delivery');
Object.assign(deliveryMachine, {
  mode:'executable', initial:'pending',
  states:['pending','leased','uncertain','sent','cancelled','failed','undeliverable'].map(id => ({id, ...(['sent','cancelled','failed','undeliverable'].includes(id)?{terminal:true}:{}), ...(id==='uncertain'?{waitingFor:'manual reconciliation'}:{})})),
  transitions:[
    ['pending','leased'], ['pending','cancelled'], ['leased','pending'], ['leased','sent'],
    ['leased','cancelled'], ['leased','failed'], ['leased','undeliverable'], ['leased','uncertain'],
    ['uncertain','pending'], ['uncertain','sent'], ['uncertain','cancelled'],
  ].map(([from,to]) => ({id:`delivery-${from}-${to}`,from,to,eventId:`delivery_${from}_${to}`,ruleIds:[],effects:[`set-status:${to}`]})),
  transition(from,to) { return this.transitions.find(t => t.from === from && t.to === to); },
});
for (const transition of deliveryMachine.transitions) events.push({id:transition.eventId});
for (const id of ['block_opened','block_watched','homework_status','opening_reached']) events.push({id});
export const invariants = [
  {id:'unique-payment-per-order', description:'Один платёж и одно участие на заказ.'},
  {id:'pinned-curriculum', description:'Участие использует закреплённую версию каталога.'},
  {id:'uncertain-not-retried', description:'Неопределённая доставка требует сверки.'},
];
