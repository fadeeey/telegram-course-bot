import test from 'node:test';
import assert from 'node:assert/strict';
import {createLearningApplication} from '../src/learning/app.mjs';
import {releaseMedia} from '../src/release-media.mjs';

test('owner-only order and rules have safe navigation', t=>{
  const app=createLearningApplication(':memory:',{secret:'test',media:releaseMedia(undefined,true)});t.after(()=>app.close());
  for (const id of [1,2,3]) app.handle(id,'start');
  const order=app.store.checkout(1,{buyerRole:'parent'});app.store.pay(1,order.id);
  const inv=app.family.createInvite(1);const req=app.family.request(2,inv.token);const verified=app.family.verify(1,inv.id,req.code);app.family.confirm(1,req.id,verified.version);
  const buttons=screen=>screen.reply_markup.inline_keyboard.flat();
  assert.ok(buttons(app.handle(1,'settings')).some(b=>b.callback_data==='my-order'));
  assert.match(app.handle(1,'my-order').text,/Статус: Оплачен/);
  for (const id of [2,3]) {
    assert.ok(!buttons(app.handle(id,'settings')).some(b=>b.callback_data==='my-order'));
    const denied=app.handle(id,'my-order'); assert.match(denied.text,/Заказ не найден/); assert.doesNotMatch(denied.text,/399|Оплачен/);
  }
  assert.ok(buttons(app.handle(1,'settings')).some(b=>b.callback_data==='rules-settings'));
  assert.ok(buttons(app.handle(1,'rules-settings')).some(b=>b.callback_data==='settings'));
});

test('rules and free video have safe navigation', t=>{
  const app=createLearningApplication(':memory:',{secret:'test',media:releaseMedia(undefined,true)});t.after(()=>app.close());
  app.handle(12,'start'); app.handle(12,'input','пропустить');
  const buttons=screen=>screen.reply_markup.inline_keyboard.flat();
  const rules=app.handle(12,'rules');
  assert.match(rules.text,/Следующий урок откроется через 7 дней после просмотра видео/);
  assert.ok(buttons(rules).some(b=>b.text==='Назад'));
  const demo=app.handle(12,'demo');
  assert.match(demo.text,/Блок 1 · Интерес и цели/);
  assert.ok(!buttons(demo).some(b=>b.callback_data==='buy'));
});

test('self purchase opens first curriculum card without sending a clip', t=>{
  const app=createLearningApplication(':memory:',{secret:'test',media:releaseMedia(undefined,true)});t.after(()=>app.close());
  const id=20, buttons=screen=>screen.reply_markup.inline_keyboard.flat();
  app.handle(id,'start');const offer=app.handle(id,'buy');
  assert.match(offer.text,/Без промокода — 3\s999 ₽[\s\S]*С промокодом АМД — 2\s999 ₽/);
  assert.doesNotMatch(offer.text,/конспект/i);
  assert.equal(buttons(offer).find(b=>b.callback_data==='payment-options').text,'Оплатить');
  assert.deepEqual(buttons(app.handle(id,'payment-options')).slice(0,2).map(b=>b.callback_data),['promo','checkout']);
  const choice=app.handle(id,'checkout');const roles=buttons(choice).filter(b=>b.callback_data.startsWith('buy-role:'));
  assert.deepEqual(roles.map(b=>b.text),['Я родитель, покупаю ребёнку','Я спортсмен, покупаю себе']);
  assert.ok(roles.every(b=>b.style===undefined));
  const selected=app.handle(id,roles[1].callback_data);assert.match(selected.text,/один Telegram-аккаунт ребёнка/);
  assert.doesNotMatch(selected.text,/тестов|деньги не списываются/i);
  assert.doesNotMatch(selected.text,/конспект/i);
  const pay=buttons(selected).find(b=>b.callback_data.startsWith('pay-athlete:'));
  assert.equal(pay.text,'Подтвердить оплату');
  const confirmation=app.handle(id,pay.callback_data);const member=app.family.access(id);
  const first=app.store.curriculum(member.id).lessons[0];
  const start=buttons(confirmation).find(b=>b.text==='Начать курс');
  assert.equal(start.callback_data,'block:'+first.id);
  const card=app.handle(id,start.callback_data);
  assert.match(card.text,new RegExp(first.title));assert.equal(card.clip,undefined);
  assert.ok(buttons(card).some(b=>b.callback_data==='video:'+first.id));
});


test('back from payment and nested guest screens preserves the active order', t=>{
  const app=createLearningApplication(':memory:',{secret:'test',media:releaseMedia(undefined,true)});t.after(()=>app.close());
  const id=32, buttons=s=>s.reply_markup.inline_keyboard.flat();
  app.handle(id,'start'); app.handle(id,'input','пропустить');
  for(const action of ['demo:about','rules:about']) assert.equal(buttons(app.handle(id,action)).find(b=>b.text==='Назад').callback_data,'about');
  app.handle(id,'buy'); app.handle(id,'payment-options');
  const roleScreen=app.handle(id,'checkout'); const order=app.store.pendingOrder(id);
  const selected=app.handle(id,`buy-role:${order.id}:parent`);
  const changing=app.handle(id,buttons(selected).find(b=>b.text==='Изменить роль').callback_data);
  const back=buttons(changing).find(b=>b.text==='Назад');
  assert.match(app.handle(id,back.callback_data).text,/Роль вашего аккаунта: Родитель/);
  app.handle(id,'payment-options'); const promo=app.handle(id,'promo');
  app.handle(id,buttons(promo).find(b=>b.text==='Назад').callback_data);
  assert.equal(app.store.pendingOrder(id).id,order.id);
  assert.equal(app.store.one('SELECT count(*) n FROM payments').n,0);
});

test('результат демо и счёт не дублируют навигацию и сохраняют прямой ввод промокода',t=>{
  const app=createLearningApplication(':memory:',{secret:'test',media:releaseMedia(undefined,true)});t.after(()=>app.close());const id=81,buttons=s=>s.reply_markup.inline_keyboard.flat();
  app.handle(id,'start');app.handle(id,'input','пропустить');const done=app.handle(id,'demo_done');
  assert.equal(buttons(done).filter(b=>b.callback_data==='demo').length,1);assert.equal(buttons(done).find(b=>b.callback_data==='demo').text,'Назад');
  const invoice=app.handle(id,'checkout'),order=app.store.pendingOrder(id);assert.ok(!buttons(invoice).some(b=>b.text==='Изменить вариант оплаты'));
  const promo=app.handle(id,buttons(invoice).find(b=>b.text==='Ввести промокод').callback_data);assert.equal(buttons(promo).find(b=>b.text==='Назад').callback_data,'order-view:'+order.id);
  assert.match(app.handle(id,'input','ошибка').text,/Промокод/);app.handle(id,'order-view:'+order.id);assert.equal(app.store.one('SELECT kind FROM learning_forms WHERE account_id=?',id),undefined);
  assert.equal(app.store.pendingOrder(id).id,order.id);assert.equal(app.store.one('SELECT count(*) n FROM payments').n,0);
});

test('из семейного доступа после покупки назад возвращается показ покупки без повторной оплаты',t=>{
  const app=createLearningApplication(':memory:',{secret:'test'});t.after(()=>app.close());const flow=app.handle,flat=s=>s.reply_markup.inline_keyboard.flat(),id=82;
  flow(id,'start');const order=app.store.checkout(id,{buyerRole:'parent'});const paid=flow(id,'pay-parent:'+order.id);const family=flow(id,flat(paid).find(b=>b.text==='Пригласить спортсмена').callback_data);
  assert.equal(flat(family).filter(b=>b.text==='На главную').length,1);assert.ok(!flat(family).some(b=>b.text==='К курсу'));
  const back=flat(family).find(b=>b.text==='Назад');assert.equal(back.callback_data,'purchase-complete');assert.match(flow(id,back.callback_data).text,/Что дальше\?/);
  const link=flow(id,flat(family).find(b=>b.text==='Пригласить спортсмена').callback_data);assert.equal(flat(link).find(b=>b.text==='Назад').callback_data,'family:purchase');assert.equal(flat(flow(id,'family:purchase')).find(b=>b.text==='Назад').callback_data,'purchase-complete');
  assert.equal(app.store.one('SELECT count(*) n FROM payments').n,1);assert.equal(flat(flow(id,'family')).find(b=>b.text==='Назад').callback_data,'settings');
  assert.doesNotMatch(flow(83,'purchase-complete').text,/Что дальше\?/);
});
