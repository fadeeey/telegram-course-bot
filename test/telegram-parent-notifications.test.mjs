import { legalDocuments, grantSummary } from './helpers/progress-sharing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { openNavigation, telegramDialog } from '../src/telegram.mjs';
import { releaseMedia } from '../src/release-media.mjs';

test('parent opens and changes notification settings through Telegram callbacks after linking', async t => {
  const media=releaseMedia(undefined,true), app=createLearningApplication(':memory:',{legalDocuments,secret:'fixture',username:'FixtureBot',media,enabled:true});
  const navigation=openNavigation(':memory:',5); t.after(()=>{navigation.close();app.close();});
  for(const id of [1,2]) app.store.observe({id});
  const member=app.store.pay(1,app.store.checkout(1,{buyerRole:'parent'}).id);
  const inv=app.family.createInvite(1), req=app.family.request(2,inv.token);
  app.family.verify(1,inv.id,req.code); app.family.confirm(1,req.id,req.version);
  grantSummary(app.family,2);
  app.store.event('homework_status',2,{block_id:'lesson-1',status:'difficulty',answer:'секретный личный ответ'});
  let visible, lastAnswer;
  const call=async(method,body)=>{
    if(method==='answerCallbackQuery'){lastAnswer=body;return true;}
    if(method==='sendMessage'){visible={chat:{id:1,type:'private'},message_id:123,has_protected_content:true,text:body.text,reply_markup:body.reply_markup};return visible;}
    if(method==='editMessageText'){visible={...visible,text:body.text,reply_markup:body.reply_markup};return visible;}
    if(method==='deleteMessage')return true;
    throw new Error('Unexpected '+method);
  };
  const handle=telegramDialog(call,'FixtureBot',new Blob(),navigation,{courseFlow:app.handle,learning:true,release:true,media});
  const press=async data=>{
    assert.ok(visible.reply_markup.inline_keyboard.flat().some(b=>b.callback_data===data),data);
    await handle({callback_query:{id:'q',from:{id:1},message:visible,data}});
    assert.equal(lastAnswer.text,undefined);
  };
  await handle({message:{chat:{id:1,type:'private'},from:{id:1},text:'/settings'}});
  await press('parent-notifications');
  assert.match(visible.text,/Уведомления родителю: включены/);
  assert.doesNotMatch(visible.text,/секретный личный ответ/);
  await press('parent-pref:type:weekly');
  assert.ok(visible.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='parent-pref:type:weekly' && b.text.startsWith('○')));
  const prefs=app.store.one('SELECT disabled FROM parent_notification_preferences WHERE account_id=? AND enrollment_id=?',1,member.id);
  assert.ok(JSON.parse(prefs.disabled).includes('weekly'));
  await press('parent-pref:toggle'); assert.match(visible.text,/выключены/);
});
