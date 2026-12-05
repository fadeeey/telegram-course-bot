import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'acorn';
import {createLearningApplication} from '../../src/learning/app.mjs';
import {learningLessons} from '../../src/learning/config.mjs';
import {openStore} from '../../src/store.mjs';
import {telegramCourse} from '../../src/telegram-course.mjs';
import {sandboxPayments} from '../../src/sandbox-payments.mjs';
import {fixtures} from './fixtures.mjs';
const root=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const digest=value=>createHash('sha256').update(value).digest('hex');
const text=value=>String(value??'').replace(/child_[A-Za-z0-9_-]{32}/g,'child_[СКРЫТО]').replace(/https:\/\/sandbox\.invalid\/bill\/[^\s]+/g,'[ЛОКАЛЬНАЯ ССЫЛКА СКРЫТА]').replace(/\b\d{6}\b/g,'[СКРЫТО]');
const media=new Map(learningLessons.flatMap(l=>[[l.clip,{type:'video',fixture:true}],['notes-'+l.id,{type:'document',fixture:true}]]));
function trackedFiles() {
  const found=new Set();
  function visit(path) {
    path=resolve(path);const relativePath=relative(root,path);
    if(found.has(relativePath))return;
    found.add(relativePath);const code=readFileSync(path,'utf8');const ast= parse(code,{ecmaVersion:'latest',sourceType:'module'});
    for(const node of ast.body) {
      const specifier=(node.type==='ImportDeclaration'||node.type==='ExportNamedDeclaration'||node.type==='ExportAllDeclaration')&&node.source?.value;
      if(typeof specifier==='string' && specifier.startsWith('.'))visit(resolve(path,'..',specifier));
    }
  }
  visit(join(root,'tools/verified-menus/generate.mjs'));visit(join(root,'tools/verified-menus/cli.mjs'));return [...found].sort();
}
export function sourceHashes(){return Object.fromEntries(trackedFiles().map(path=>[path,digest(readFileSync(join(root,path)))]));}
function makeApp(){let now=Date.parse('2026-12-01T12:00:00Z');const app=createLearningApplication(':memory:',{secret:'offline-test-only',botId:1,username:'FixtureBot',media,adminIds:new Set([99]),enabled:true,now:()=>now});return {app,advance:ms=>now+=ms,getNow:()=>now,setNow:x=>now=x};}
function makeLegacy(mode){
  const now=()=>Date.parse('2026-12-01T12:00:00Z'),sandbox=mode==='legacy-sandbox';
  const store=openStore(':memory:',{now,externalPayments:sandbox,price:299900});
  const client={async createInvoice(){return {id:'1',url:'https://sandbox.invalid/bill/1'};},async invoice(){return null;},async payment(){return null;},async findInvoices(){return [];},async findPayments(){return [];},linkFor(){return 'https://sandbox.invalid/bill/1';}};
  const payments=sandbox?sandboxPayments(store,client,'offline-test-only',{now}):undefined;
  const flow=telegramCourse(store,'FixtureBot','FixtureAuthor',{release:mode!=='legacy-demo',media,price:299900,payments});return {store,flow};
}
const buttonKind=b=>b.callback_data!==undefined?'callback':b.url!==undefined?'url':b.copy_text!==undefined?'copy':'unsupported';
function publicButton(b,id){const kind=buttonKind(b);const payload=kind==='callback'?b.callback_data:kind==='url'?text(b.url):kind==='copy'?'[СКРЫТО]':undefined;return {id,text:text(b.text),kind,...(payload!==undefined?{payload}: {})};}
// These two event types are write-only audit/interaction rows: no application query reads them.
// Keep every other row, including event history, forms, queue and authorization state.
function logicalState(db) {
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const data=tables.map(({name})=>{
    const escaped=name.replaceAll('"','""');
    const filter=name==='events'?" WHERE type NOT IN ('interaction','architecture_transition')":'';
    const rows=db.prepare(`SELECT * FROM "${escaped}"${filter}`).all().map(row=>JSON.stringify(row,(_,v)=>typeof v==='bigint'?String(v):v)).sort();
    return [name,rows];
  });
  return digest(JSON.stringify(data));
}
const stateKey=(fixture,screen,clock,db)=>digest(JSON.stringify([fixture.id,clock,screen,logicalState(db)]));
function isScreen(value){return value&&typeof value==='object'&&(typeof value.text==='string'||typeof value.caption==='string'||value.clip||value.rich_message);}
function makeMenu(fixture,screen,path,entry){const id=`menu:${fixture.id}:${path||'root'}`;const rows=screen.reply_markup?.inline_keyboard??[];return {id,fixtureId:fixture.id,entry,text:text(screen.text),caption:screen.caption?text(screen.caption):null,richMessage:screen.rich_message??null,media:screen.clip?{key:screen.clip,restricted:Boolean(screen.restricted)}:null,keyboard:rows.map((row,r)=>row.map((button,c)=>publicButton(button,`${id}:button:${r}:${c}`))),evidence:{scenario:fixture.id,step:path||'root',execution:'handler'}};}
export async function buildVerifiedMenus({maxDepth=6,maxMenusPerFixture=80}={}) {
  const menus=[],edges=[],results=[],unobserved=[];let startMenuId;
  for(const fixture of fixtures){const learning=fixture.mode==='learning';let env=learning?makeApp():makeLegacy(fixture.mode);const call=learning?(action,input)=>env.app.handle(fixture.actor,action,input):(action,input)=>env.flow(fixture.actor,action,input);
    try {
      const first=learning?await fixture.setup(env):await call(fixture.entry);
      if(!isScreen(first)){unobserved.push({fixtureId:fixture.id,reason:'Стартовый обработчик не вернул экран.'});continue;}
      const initial=learning?env.app.store.db.serialize():null;
      const rootId=`menu:${fixture.id}:root`;const visited=new Map();
      if(learning)visited.set(stateKey(fixture,first,env.getNow(),env.app.store.db),rootId);
      const queue=[{screen:first,path:'',depth:0,db:initial,clock:learning?env.getNow():null,replay:[],ancestors:[]}];let count=0;
      while(queue.length && count<maxMenusPerFixture){const node=queue.shift(),menu=makeMenu(fixture,node.screen,node.path,node.depth?null:fixture.entry);menus.push(menu);count++;if(fixture.id==='learning-visitor'&&!node.path)startMenuId=menu.id;
        const original=node.screen.reply_markup?.inline_keyboard??[];
        for(let r=0;r<original.length;r++)for(let c=0;c<original[r].length;c++){
          const button=original[r][c], publicBtn=menu.keyboard[r][c],kind=buttonKind(button),edge={fromMenuId:menu.id,buttonId:publicBtn.id,row:r,column:c,result:'unsupported',transportEffects:[],evidence:{scenario:fixture.id,step:node.path||'root',execution:'handler',isolation:learning?'sqlite-snapshot':'fresh-replay'}};
          if(kind==='url'||kind==='copy'){edge.result=kind==='url'?'external':'copy';edges.push(edge);continue;}
          if(kind!=='callback'){edges.push(edge);continue;}
          if(node.depth>=maxDepth){unobserved.push({fixtureId:fixture.id,menuId:menu.id,buttonId:publicBtn.id,reason:'Лимит глубины: кнопка показана, но не нажата.'});edges.push(edge);continue;}
          try {
            let callback=button.callback_data;
            if(learning){env.app.store.db.deserialize(node.db);env.setNow(node.clock);}
            else {
              env.store.close();env=makeLegacy(fixture.mode);let screen=await call(fixture.entry);
              for(const [rr,cc,expected] of node.replay){const replayButton=screen?.reply_markup?.inline_keyboard?.[rr]?.[cc];if(!replayButton||replayButton.callback_data!==expected)throw new Error('replay_mismatch');screen=await call(replayButton.callback_data);}
              if(JSON.stringify(screen)!==JSON.stringify(node.screen))throw new Error('replay_mismatch');
              const actual=screen?.reply_markup?.inline_keyboard?.[r]?.[c];if(!actual||actual.callback_data!==callback)throw new Error('replay_mismatch');callback=actual.callback_data;
            }
            const result=await call(callback);
            if(isScreen(result)){
              const key=learning?stateKey(fixture,result,env.getNow(),env.app.store.db):null;
              if(key && visited.has(key)){edge.result='message';edge.toMenuId=visited.get(key);edge.evidence.equivalence='screen-clock-and-logical-sqlite-state';}
              else if(count+queue.length>=maxMenusPerFixture){unobserved.push({fixtureId:fixture.id,menuId:menu.id,buttonId:publicBtn.id,reason:'Лимит числа экранов.'});edge.result='unsupported';}
              else {const path=node.path?`${node.path}.${r}-${c}`:`${r}-${c}`;const next=makeMenu(fixture,result,path,null);edge.result='message';edge.toMenuId=next.id;if(key)visited.set(key,next.id);queue.push({screen:result,path,depth:node.depth+1,db:learning?env.app.store.db.serialize():null,clock:learning?env.getNow():null,replay:[...node.replay,[r,c,callback]]});}
            } else edge.result='no_message';
          } catch(error){edge.result=error.message==='replay_mismatch'?'unsupported':'error';unobserved.push({fixtureId:fixture.id,menuId:menu.id,buttonId:publicBtn.id,reason:edge.result==='unsupported'?'Не удалось воспроизвести тот же callback.':'Обработчик завершился ошибкой в offline fixture.'});}
          edges.push(edge);
        }
      }
      for(const node of queue)unobserved.push({fixtureId:fixture.id,reason:'Очередь остановлена лимитом экранов.',step:node.path});
    } finally {learning?env.app.close():env.store.close();}
  }
  const fixtureList=fixtures.map(({id,title,mode,actor,entry})=>({id,title,mode,context:{actor:'synthetic-'+actor,entry,execution:'offline-handler',clock:'2026-12-01T12:00:00.000Z'}}));
  // Visual grouping is a reporting metric only; it does not merge states or create edges.
  const canonical=value=>String(value??'').replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi,'{uuid}');
  const modeByFixture=new Map(fixtureList.map(f=>[f.id,f.mode])), edgeByButton=new Map(edges.map(e=>[e.buttonId,e]));
  const views=new Set(), combinations=new Map();
  for(const menu of menus) {
    const visible=JSON.stringify([modeByFixture.get(menu.fixtureId),canonical(menu.text),canonical(menu.caption),menu.media,
      menu.keyboard.map(row=>row.map(b=>[b.text,b.kind,canonical(b.payload)]))]);
    views.add(visible);
    for(let r=0;r<menu.keyboard.length;r++)for(let c=0;c<menu.keyboard[r].length;c++) {
      const button=menu.keyboard[r][c],key=visible+':'+r+':'+c;
      combinations.set(key,Boolean(combinations.get(key))||edgeByButton.get(button.id)?.result!=='unsupported');
    }
  }
  const uniqueVisible=views.size,uniqueButtonContexts=combinations.size,unobservedUnique=[...combinations.values()].filter(x=>!x).length;
  return {schemaVersion:1,sourceHashes:sourceHashes(),startMenuId,fixtures:fixtureList,menus,edges,coverage:{uniqueVisible,uniqueButtonContexts,unobservedUnique,visualMetricScope:'Одинаковый вид в пределах режима; наблюдение в другом контексте не доказывает переход для всех состояний.',observed:edges.filter(e=>e.result!=='unsupported').length,unobserved,unsupported:edges.filter(e=>e.result==='unsupported').length,limits:{maxDepth,maxMenusPerFixture},scope:'Только показанные в конечном наборе offline-сценариев экраны; транспорт Telegram не запускался.'}};
}
export function validate(snapshot){
  const errors=[], menus=new Map(), buttons=new Set(), seenEdges=new Set(), allowed=new Set(['message','external','copy','no_message','error','unsupported']);
  for(const menu of snapshot.menus){if(menus.has(menu.id))errors.push('duplicate_menu:'+menu.id);menus.set(menu.id,menu);for(const row of menu.keyboard)for(const button of row){if(buttons.has(button.id))errors.push('duplicate_button:'+button.id);buttons.add(button.id);}}
  if(!menus.has(snapshot.startMenuId))errors.push('missing_start');
  for(const edge of snapshot.edges){const menu=menus.get(edge.fromMenuId),button=menu?.keyboard?.[edge.row]?.[edge.column];
    if(!menu||!button||button.id!==edge.buttonId||!buttons.has(edge.buttonId))errors.push('invalid_edge:'+edge.buttonId);
    if(seenEdges.has(edge.buttonId))errors.push('duplicate_edge:'+edge.buttonId);seenEdges.add(edge.buttonId);
    if(!allowed.has(edge.result))errors.push('invalid_result:'+edge.buttonId);
    if(edge.result==='message'&&(!menus.has(edge.toMenuId)||menus.get(edge.toMenuId).fixtureId!==menu?.fixtureId))errors.push('missing_target:'+edge.buttonId);
    if(edge.result!=='message'&&edge.toMenuId)errors.push('unexpected_target:'+edge.buttonId);
  }
  for(const id of buttons)if(!seenEdges.has(id))errors.push('missing_edge:'+id);
  return errors;
}
