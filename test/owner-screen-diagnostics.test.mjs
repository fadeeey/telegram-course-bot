import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerScreenDiagnostics } from '../src/telegram.mjs';
import { createLearningApplication } from '../src/learning/app.mjs';

test('only successful owner private text screens produce minimal local diagnostics', async()=>{
  const logs=[],calls=[], owners=new Set([42]); let fail=false;
  const call=async(method,params)=>{calls.push({method,params});if(fail)throw Error('failure');return {message_id:123,chat:{id:params.chat_id,type:params.chat_id===42?'private':'group'}};};
  const traced=ownerScreenDiagnostics(call,owners,line=>logs.push(JSON.parse(line)),()=>new Date('2026-01-02T03:04:05.000Z'));
  await traced('sendMessage',{chat_id:42,text:'Выберите действие в меню.',reply_markup:{inline_keyboard:[]}});
  await traced('editMessageText',{chat_id:42,message_id:123,text:'Личные данные и пароль'});
  await traced('sendMessage',{chat_id:43,text:'не владелец'});
  await traced('sendVideo',{chat_id:42,caption:'Выберите действие в меню.'});
  fail=true;await assert.rejects(traced('sendMessage',{chat_id:42,text:'секрет'}));
  assert.deepEqual(logs,[{event:'owner_text_screen',time:'2026-01-02T03:04:05.000Z',message_id:123,source:'send',generic_menu:true},{event:'owner_text_screen',time:'2026-01-02T03:04:05.000Z',message_id:123,source:'edit',generic_menu:false},{event:'owner_video',time:'2026-01-02T03:04:05.000Z',message_id:123,source:'send',outcome:'success'}]);
  assert.equal(calls.length,5);const output=JSON.stringify(logs);for(const data of ['42','секрет','пароль','Личные данные','Выберите действие','callback'])assert.equal(output.includes(data),false);
  fail=false;await ownerScreenDiagnostics(call,owners,()=>{throw Error('log failure');})( 'sendMessage',{chat_id:42,text:'ok'});
});

test('unhandled active forms stay silent while real forms and navigation still work',()=>{
  const app=createLearningApplication(':memory:',{secret:'menu-origin',ownerIds:new Set([42])});try{
    assert.ok(app.handle(42,'start'));assert.ok(app.handle(42,'input','/skip'));const now=app.store.now();
    app.store.run('INSERT OR REPLACE INTO learning_forms VALUES(?,?,?,?)',42,'unknown-test','{}',now+60000);
    assert.equal(app.handle(42,'input','unrecognised'),undefined);
    assert.ok(app.handle(42,'start').reply_markup);app.handle(42,'account-name');assert.match(app.handle(42,'input','1234').text,/имя/i);
    app.handle(42,'promo');assert.match(app.handle(42,'input','bad').text,/промокод/i);
  }finally{app.close();}
});

test('outbox delivery uses the same diagnostic wrapper only for the owner',async()=>{
  const app=createLearningApplication(':memory:',{secret:'menu-outbox'});const logs=[];
  try {
    app.store.observe({id:42});app.store.observe({id:43});
    const send=ownerScreenDiagnostics(async(_method,params)=>({message_id:99,chat:{id:params.chat_id,type:'private'}}),new Set([42]),line=>logs.push(JSON.parse(line)),()=>new Date('2026-01-02T03:04:05.000Z'));
    app.outbox.enqueue({key:'fixture-owner',recipient:42,kind:'reply'});app.outbox.enqueue({key:'fixture-other',recipient:43,kind:'reply'});
    await app.outbox.tick(send,()=>({text:'Личный текст',reply_markup:{inline_keyboard:[]}}));
    assert.deepEqual(logs,[{event:'owner_text_screen',time:'2026-01-02T03:04:05.000Z',message_id:99,source:'send',generic_menu:false}]);
    assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE status='sent'").n,2);
  }finally{app.close();}
});

test('free navigation and video diagnostics log only safe owner enums',async()=>{
  const logs=[];const wrapped=ownerScreenDiagnostics(async(method,p)=>{if(method==='editMessageMedia')throw Error('sensitive provider text');return {message_id:77,chat:{id:p.chat_id,type:'private'}};},new Set([42]),x=>logs.push(JSON.parse(x)),()=>new Date('2026-01-02T03:04:05.000Z'));
  wrapped.trace(42,'stale_free',12);wrapped.trace(42,'open_free',12);wrapped.trace(43,'open_free',12);wrapped.trace(42,'unknown callback text',12);
  await wrapped('sendVideo',{chat_id:42,video:'file:///secret'});
  await assert.rejects(wrapped('editMessageMedia',{chat_id:42,message_id:12,media:{type:'video',media:'file:///secret'}}));
  await assert.rejects(wrapped('editMessageMedia',{chat_id:43,message_id:13,media:{type:'video',media:'file:///secret'}}));
  assert.deepEqual(logs.map(x=>x.event),['stale_free','open_free','owner_video','owner_video']);
  assert.equal(logs[2].source,'send');assert.equal(logs[2].outcome,'success');assert.equal(logs[3].source,'edit');assert.equal(logs[3].outcome,'failure');
  for(const secret of ['42','43','secret','sensitive','callback','file:'])assert.equal(JSON.stringify(logs).includes(secret),false);
});
