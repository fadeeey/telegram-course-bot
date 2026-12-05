// Test-only, in-memory scenarios built with the application's public APIs.
const day=24*60*60*1000;
const observe=(app,id)=>app.store.observe({id});
function buy(app,id,role='athlete') { observe(app,id); const order=app.store.checkout(id,{buyerRole:role}); return app.store.pay(id,order.id); }
function link(app,buyer,guest) {
  observe(app,guest);const invite=app.family.createInvite(buyer);const request=app.family.request(guest,invite.token);
  const verified=app.family.verify(buyer,invite.id,request.code);app.family.confirm(buyer,request.id,verified.version);
}
export const fixtures = [
  {id:'learning-visitor',title:'Посетитель · старт',mode:'learning',actor:1,entry:'/start',setup:async ({app})=>app.handle(1,'start')},
  {id:'learning-checkout',title:'Покупка · выбор роли',mode:'learning',actor:1,entry:'checkout',setup:async ({app})=>{await app.handle(1,'start');return app.handle(1,'checkout');}},
  {id:'learning-athlete',title:'Спортсмен · курс',mode:'learning',actor:1,entry:'course',setup:async ({app})=>{buy(app,1);return app.handle(1,'course');}},
  {id:'learning-parent',title:'Родитель · покупатель',mode:'learning',actor:1,entry:'course',setup:async ({app})=>{buy(app,1,'parent');link(app,1,2);return app.handle(1,'course');}},
  {id:'learning-family-athlete',title:'Спортсмен · семейный доступ',mode:'learning',actor:2,entry:'course',setup:async ({app})=>{buy(app,1,'parent');link(app,1,2);return app.handle(2,'course');}},
  {id:'learning-family-parent',title:'Родитель · приглашённый',mode:'learning',actor:2,entry:'course',setup:async ({app})=>{buy(app,1);link(app,1,2);return app.handle(2,'course');}},
  {id:'learning-settings',title:'Настройки участника',mode:'learning',actor:1,entry:'settings',setup:async ({app})=>{buy(app,1);return app.handle(1,'settings');}},
  {id:'learning-profile-form',title:'Форма профиля',mode:'learning',actor:1,entry:'profile:name',setup:async ({app})=>{buy(app,1);return app.handle(1,'profile:name');}},
  {id:'learning-habits',title:'Привычки после просмотра',mode:'learning',actor:1,entry:'habits',setup:async ({app})=>{buy(app,1);app.blocks.open(1,'lesson-1');app.blocks.watch(1,'lesson-1');app.reminders.putHabit(1,'lesson-1','daily');return app.handle(1,'habits');}},
  {id:'learning-wait',title:'Курс · ожидание следующего блока',mode:'learning',actor:1,entry:'course',setup:async ({app})=>{buy(app,1);app.blocks.open(1,'lesson-1');app.blocks.watch(1,'lesson-1');app.blocks.homework(1,'lesson-1','done');app.blocks.finish(1,'lesson-1');return app.handle(1,'course');}},
  {id:'learning-unlocked',title:'Курс · следующий блок открыт',mode:'learning',actor:1,entry:'course',setup:async ({app,advance})=>{buy(app,1);app.blocks.open(1,'lesson-1');app.blocks.watch(1,'lesson-1');app.blocks.homework(1,'lesson-1','done');app.blocks.finish(1,'lesson-1');advance(7*day);return app.handle(1,'course');}},
  {id:'learning-help',title:'Помощь посетителю',mode:'learning',actor:1,entry:'help',setup:async ({app})=>{await app.handle(1,'start');return app.handle(1,'help');}},
  {id:'learning-admin',title:'Поддержка · администратор',mode:'learning',actor:99,entry:'admin',setup:async ({app})=>{await app.handle(1,'start');await app.handle(99,'start');app.support.create(1,'technical','Тестовое обращение');return app.handle(99,'admin');}},
  {id:'legacy-demo',title:'Прежний курс · демонстрация',mode:'legacy-demo',actor:1,entry:'course'},
  {id:'legacy-preview',title:'Прежний курс · программа',mode:'legacy-preview',actor:1,entry:'about'},
  {id:'legacy-sandbox',title:'Прежний курс · тестовый счёт',mode:'legacy-sandbox',actor:1,entry:'buy'},
];
