import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { telegramClient, telegramDialog, openNavigation, ownerScreenDiagnostics } from '../src/telegram.mjs';

test('learning start, free video, old screen and return follow Telegram media rules',async t=>{
  const media=new Map([['lesson-1',{path:'/tmp/synthetic-lesson.mp4',type:'video',fingerprint:'synthetic'}]]);
  const app=createLearningApplication(':memory:',{secret:'video-test',media}); const nav=openNavigation(':memory:',5);t.after(()=>{nav.close();app.close();});
  const calls=[];let next=1;const messages=new Map();
  const call=async(method,body)=>{calls.push({method,body});if(method==='sendMessage'){const m={message_id:next++,chat:{id:body.chat_id,type:'private'},text:body.text,reply_markup:body.reply_markup,has_protected_content:true};messages.set(m.message_id,m);return m;}
    if(method==='sendVideo'){assert.match(body.video,/^file:\/\//);const m={message_id:next++,chat:{id:body.chat_id,type:'private'},video:{file_id:'fixture'},caption:body.caption,reply_markup:body.reply_markup,has_protected_content:true};messages.set(m.message_id,m);return m;}
    if(method==='editMessageMedia'){const m=messages.get(body.message_id);assert.match(body.media.media,/^file:\/\//);Object.assign(m,{video:{file_id:'fixture'},caption:body.media.caption,reply_markup:body.reply_markup});return m;}
    if(method==='editMessageText'){const m=messages.get(body.message_id);Object.assign(m,{text:body.text,reply_markup:body.reply_markup});return m;}
    return true;};
  const localClient=telegramClient('fixture',undefined,async(url,options)=>{const u=new URL(url);assert.equal(u.origin,'http://telegram-bot-api:8081');const method=u.pathname.split('/').pop();const body=JSON.parse(options.body);try{return new Response(JSON.stringify({ok:true,result:await call(method,body)}),{status:200});}catch{return new Response(JSON.stringify({ok:false,error_code:400,description:'bad request'}),{status:400});}},true);
  const logs=[];const traced=ownerScreenDiagnostics(localClient,new Set([10]),line=>logs.push(JSON.parse(line)));
  const h=telegramDialog(traced,'FixtureBot',new Blob(),nav,{courseFlow:app.handle,learning:true,release:true,localApi:true,media,traceOwnerEvent:traced.trace});
  const start=id=>h({message:{chat:{id,type:'private'},from:{id},text:'/start'}});
  const press=(id,m,data)=>h({callback_query:{id:'q',from:{id},message:m,data}});
  await start(10);assert.match(messages.get(1).text,/Как тебя зовут/);
  await h({message:{chat:{id:10,type:'private'},from:{id:10},text:'/skip'}});const home=messages.get(2);assert.ok(home.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='demo'));
  await start(10);const current=messages.get(3);assert.ok(current.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='demo'));
  calls.length=0;await press(10,home,'demo');assert.ok(calls.some(x=>x.method==='answerCallbackQuery'&&/старое меню/.test(x.body.text)));assert.ok(!calls.some(x=>x.method==='sendVideo'));assert.ok(logs.some(x=>x.event==='stale_free'));
  calls.length=0;await press(10,current,'demo');assert.ok(calls.some(x=>x.method==='editMessageMedia'));assert.ok(!calls.some(x=>x.method==='sendVideo'));const video=messages.get(nav.get(10));assert.ok(video.video);assert.ok(logs.some(x=>x.event==='open_free'));assert.ok(logs.some(x=>x.event==='owner_video'&&x.source==='edit'&&x.outcome==='success'));
  calls.length=0;await press(10,video,'demo_done');assert.ok(calls.some(x=>x.method==='sendMessage'));assert.match(messages.get(nav.get(10)).text,/Попробуй выбрать/);calls.length=0;await press(10,video,'demo');assert.ok(calls.some(x=>x.method==='answerCallbackQuery'&&/старое меню/.test(x.body.text)));assert.ok(!calls.some(x=>x.method==='editMessageMedia'));
  await start(20);await h({message:{chat:{id:20,type:'private'},from:{id:20},text:'/skip'}});const oldPaidScreen=messages.get(nav.get(20));const o=app.store.checkout(20,{buyerRole:'athlete'});app.store.pay(20,o.id);await start(20);assert.match(messages.get(nav.get(20)).text,/Главная/);calls.length=0;await press(20,oldPaidScreen,'demo');assert.ok(calls.some(x=>x.method==='answerCallbackQuery'&&/старое меню/.test(x.body.text)));assert.ok(!calls.some(x=>x.method==='editMessageMedia'));
});

test('edited protected video is retired if Telegram does not confirm protection',async()=>{
  const nav=openNavigation(':memory:',5);nav.set(10,8);const calls=[];
  try {const call=async(method,body)=>{calls.push({method,body});if(method==='editMessageMedia')return {message_id:8,video:{file_id:'v'}};if(method==='sendMessage')return {message_id:10};return true;};
    const media=new Map([['lesson-1',{path:'/tmp/synthetic-lesson.mp4',type:'video',fingerprint:'x'}]]);
    const handle=telegramDialog(call,'FixtureBot',new Blob(),nav,{learning:true,release:true,localApi:true,media,courseFlow:()=>({clip:'lesson-1',text:'video',restricted:true})});
    await handle({callback_query:{id:'q',from:{id:10},data:'video:lesson-1',message:{message_id:8,chat:{id:10,type:'private'},has_protected_content:true}}});
    assert.ok(calls.some(x=>x.method==='deleteMessage'&&x.body.message_id===8));assert.notEqual(nav.get(10),8);
  }finally{nav.close();}
});
