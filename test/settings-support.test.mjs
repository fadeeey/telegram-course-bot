import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';

const buttons = view => view.reply_markup.inline_keyboard.flat();
const target = (view, prefix) => buttons(view).find(b => b.callback_data?.startsWith(prefix)).callback_data;
const back = view => buttons(view).find(b => b.text.includes('Назад')).callback_data;
function setup(t) {
  const app = createLearningApplication(':memory:', { secret:'fixture', username:'FixtureBot', ownerIds:new Set([90,91]) });
  t.after(() => app.close());
  const run = (id, action, input) => app.handle(id, action, input, { chatType:'private', chat:{id,type:'private'}, user:{id} });
  const owner = (action,input) => run(90,action,input);
  const ask = (id, text) => {
    run(id, target(run(id, 'help'), 'support-ask'));
    return run(id, 'input', text);
  };
  return { app, run, owner, ask };
}

test('settings and help keep their own return paths without legal files or consent', t => {
  const { app, run } = setup(t);
  const settings = run(1, 'settings');
  const data = run(1, target(settings, 'support-settings-data'));
  assert.equal(back(data), 'settings');
  assert.equal(back(run(1, target(data, 'support-settings-delete'))), 'support-settings-data');
  assert.equal(back(run(1,'privacy')), 'help');
  const course = run(1, target(settings,'settings-course'));
  assert.equal(back(course), 'settings');
  const docs = run(1, target(course,'legal-settings'));
  assert.equal(back(docs), 'settings-course');
  assert.match(docs.text,/Документы сейчас недоступны/);
  assert.equal(back(run(1,target(run(1,'help'),'legal'))), 'help');
  assert.equal(app.store.one("SELECT 1 FROM sqlite_master WHERE name='learning_beta_assent'"),undefined);
  assert.equal(app.store.one('SELECT count(*) n FROM deletion_requests').n,0);
});

test('owner answers a real menu ticket in private and author continues the same thread', async t => {
  const { app, run, owner, ask } = setup(t);
  run(1, 'start');
  run(1, 'input', '/skip');
  const original = ask(1, 'Текст вопроса');
  const home = owner('admin');
  assert.ok(buttons(home).some(b=>b.text.includes('новых: 1')));
  const list = owner(target(home,'support-admin-list'));
  const tid = target(list,'support-ticket:');
  assert.equal(app.support.authorized(90,'orders'),false);
  assert.equal(app.support.authorized(90,'psychology'),false);
  assert.doesNotMatch(run(2,tid).text,/Текст вопроса/);
  assert.doesNotMatch(app.handle(90,tid,undefined,{chatType:'group'}).text,/Текст вопроса/);
  assert.doesNotMatch(app.handle(90,tid,undefined,{chatType:'private',chat:{id:2,type:'private'}}).text,/Текст вопроса/);
  const card = owner(tid);
  assert.match(card.text,/Текст вопроса/);
  owner(target(card,'support-reply'));
  const preview = owner('input','Приватный ответ');
  assert.match(preview.text,/Предпросмотр ответа/);
  assert.equal(app.store.one('SELECT count(*) n FROM outbox').n,0);
  const send = target(preview,'support-send');
  assert.match(run(91,send).text,/устарело/);
  assert.match(owner(send).text,/очереди/);
  assert.match(owner(send).text,/устарело/);
  const sent = [];
  await app.outbox.tick(async (method, body) => { sent.push(body);return {message_id:7}; },app.prepareNotice);
  assert.equal(sent.length,1);
  assert.equal(sent[0].chat_id,1);
  assert.equal(sent[0].protect_content,true);
  assert.match(sent[0].text,/Приватный ответ/);
  assert.equal(buttons(sent[0])[0].url,'https://t.me/FixtureBot?start=go_ticket_'+tid.split(':')[1]);
  assert.match(owner(tid).text,/Доставка: отправлено/);
  const answer = run(1,tid);
  assert.match(answer.text,/Приватный ответ/);
  assert.equal(target(answer,'support-more'),target(original,'support-more'));
  run(1,target(answer,'support-more'));
  run(1,'input','Ещё вопрос');
  assert.match(owner(tid).text,/Новое[\s\S]*3\/3[\s\S]*Ещё вопрос/);
  assert.equal(app.store.one('SELECT count(*) n FROM support_tickets').n,1);
  for (const table of ['events','support_audit','outbox']) assert.doesNotMatch(JSON.stringify(app.store.all('SELECT * FROM '+table)),/Приватный ответ|Текст вопроса/);
});

test('stale preview cannot cross conversations, survive followup or expose psychology tickets', t => {
  const { app, run, owner, ask } = setup(t);
  ask(1,'Первый'); ask(2,'Второй');
  const cards = buttons(owner('support-admin-list:0')).map(b=>b.callback_data).filter(x=>x.startsWith('support-ticket:'));
  const preview = card => { owner(target(owner(card),'support-reply')); return target(owner('input','Ответ'),'support-send'); };
  const old = preview(cards[0]);
  const fresh = preview(cards[1]);
  assert.match(owner(old).text,/устарело/);
  const tid = cards[1].split(':')[1];
  app.support.followup(1,tid,'Уточнение');
  assert.match(owner(fresh).text,/изменился/);
  assert.equal(app.store.one('SELECT count(*) n FROM outbox').n,0);
  app.store.run("UPDATE support_tickets SET category='psychology' WHERE id=?",tid);
  assert.doesNotMatch(owner(cards[1]).text,/Уточнение/);
  assert.ok(!buttons(owner('support-admin-list:0')).some(b=>b.callback_data===cards[1]));
  assert.match(run(1,cards[1]).text,/Уточнение/);
});
