import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { openNavigation, telegramDialog } from '../src/telegram.mjs';

const buttons = view => view.reply_markup.inline_keyboard.flat();
const labels = view => view.reply_markup.inline_keyboard.map(row => row.map(b => b.text));
const owner = { id: 99 };
const chat = { ...owner, type:'private' };
const context = { chatType:'private', chat, user:owner };
const marker = '❗ ТЕСТ ❗\n\n';
function setup(t, options = {}) {
  const app = createLearningApplication(':memory:', { secret:'fixture', username:'FixtureBot',
    ownerIds:new Set([99]), adminIds:new Set([98]), remindersEnabled:true, ...options });
  t.after(() => app.close());
  return { app, show: action => app.handle(99, action, undefined, context) };
}

test('preview catalogue excludes inactive series, manual replies, stale questions and ordinary screens', t => {
  for (const [remindersEnabled,enabled] of [[false,false],[false,true],[true,false],[true,true]]) {
    const {app,show} = setup(t, {remindersEnabled,enabled});
    const views = buttons(show('owner:previews')).filter(b=>b.callback_data.startsWith('owner:preview:'));
    const keys = views.map(b=>b.callback_data.slice(14));
    assert.equal(keys.includes('training'),remindersEnabled);
    assert.equal(keys.filter(k=>k.startsWith('marketing')).length,remindersEnabled && enabled ? 2 : 0);
    assert.equal(keys.filter(k=>k.startsWith('block-')).length,5);
    assert.equal(keys.filter(k=>k.startsWith('parent-')).length,remindersEnabled ? 5 : 0);
    for(const key of ['reply','checkin','start','demo','settings','payment-options','legacy-sandbox-payment']) {
      assert.ok(!keys.includes(key));
      assert.ok(!show('owner:preview:'+key).notificationPreview);
    }
    const seen = new Set();
    for(const b of views) {
      assert.doesNotMatch(b.text,/[A-Za-z_]/);
      assert.ok(Buffer.byteLength(b.callback_data)<=64);
      const view=show(b.callback_data);
      assert.ok(view.text.startsWith(marker));
      assert.ok(view.text.length<=4096);
      assert.doesNotMatch(view.text,/\(пример\)|owner:|example\.invalid|FixtureBot/);
      assert.ok(buttons(view).length>0);
      for(const button of buttons(view)) assert.deepEqual(button,{text:button.text,callback_data:'owner:noop'});
      seen.add(JSON.stringify([view.text,labels(view)]));
    }
    assert.equal(seen.size,views.length);
    for(const action of ['owner:previews',views[0].callback_data]) {
      assert.match(app.handle(98,action,undefined,{chatType:'private',chat:{id:98,type:'private'}}).text,/владельцу/);
      assert.match(app.handle(99,action,undefined,{chatType:'group'}).text,/личном чате/);
    }
  }
});

test('preview matches actual prepared access notice and does not change delivery', t => {
  const {app,show}=setup(t);
  app.grants.grant(99,123,'athlete');
  const job=app.store.one("SELECT * FROM outbox WHERE kind='grant-open'");
  const real=app.prepareNotice({...job,data:JSON.parse(job.data)});
  const sample=show('owner:preview:grant-open');
  assert.equal(sample.text,marker+real.text);
  assert.deepEqual(labels(sample),labels(real));
  assert.ok(buttons(real)[0].url);
  assert.deepEqual(app.store.one('SELECT * FROM outbox WHERE key=?',job.key),job);
});

test('Telegram sends separate protected samples only to owner and acknowledges every inert button', async t => {
  const {app}=setup(t,{enabled:true});
  const navigation=openNavigation(':memory:',5);
  t.after(()=>navigation.close());
  const calls=[];
  let menu, sequence=0;
  const call=async(method,body)=>{
    calls.push({method,body});
    if(method==='sendMessage'){
      const sent={...body,chat,message_id:++sequence,has_protected_content:true};
      if(!menu) menu=sent;
      return sent;
    }
    if(method==='editMessageText')return menu={...menu,...body};
    return true;
  };
  const handle=telegramDialog(call,'FixtureBot',new Blob(),navigation,{courseFlow:app.handle,learning:true,release:true});
  const tap=(message,data)=>handle({callback_query:{id:'tap',message,from:owner,data}});
  await handle({message:{chat,from:owner,text:'/admin'}});
  await tap(menu,buttons(menu).find(b=>b.callback_data==='owner:previews').callback_data);
  const items=buttons(menu).filter(b=>b.callback_data.startsWith('owner:preview:'));
  assert.equal(items.length,22);
  const snapshot=()=>['events','orders','outbox','learning_forms','learning_owner_audit','accounts'].map(table=>app.store.all('SELECT * FROM '+table));
  const before=snapshot();
  for(const item of items){
    calls.length=0;
    await tap(menu,item.callback_data);
    assert.deepEqual(calls.map(c=>c.method),['sendMessage','answerCallbackQuery']);
    const sample=calls[0].body;
    assert.equal(sample.chat_id,99);
    assert.equal(sample.protect_content,true);
    assert.ok(sample.text.startsWith(marker));
    if(item.callback_data==='owner:preview:payment-invoice'){
      assert.deepEqual(labels(sample),[['💳 Перейти к оплате'],['🔍 Проверить оплату'],['🔙 Назад']]);
      assert.match(sample.text,/^❗ ТЕСТ ❗\n\nСчёт готов\.\n\nСумма к оплате/);
    }
    for(const b of buttons(sample)){
      calls.length=0;
      await tap({...sample,chat,message_id:sequence,has_protected_content:true},b.callback_data);
      assert.deepEqual(calls,[{method:'answerCallbackQuery',body:{callback_query_id:'tap'}}]);
    }
    assert.equal(navigation.get(99),menu.message_id);
  }
  assert.deepEqual(snapshot(),before);
});
