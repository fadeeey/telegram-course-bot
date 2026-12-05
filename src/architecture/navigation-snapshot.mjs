import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHash } from 'node:crypto';
import { parse } from 'acorn';

const hash = value => createHash('sha256').update(value).digest('hex');
const short = value => hash(value).slice(0,12);
const exprName = node => node?.type === 'Identifier' ? node.name : node?.type === 'MemberExpression' ? exprName(node.object)+'.'+(node.computed?'[]':exprName(node.property)) : '';
const property = (node,key) => node?.type === 'ObjectExpression' ? node.properties.find(p=>p.type==='Property' && (p.key.name ?? p.key.value)===key)?.value : undefined;
function template(node,code,constants=new Map()) {
  if(node?.type==='Identifier' && constants.has(node.name))return {template:constants.get(node.name),params:[]};
  if (!node) return {template:'',params:[]};
  if (node.type==='Literal') return {template:String(node.value ?? ''),params:[]};
  if (node.type==='TemplateLiteral') {
    const params=[]; let value=node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
    node.expressions.forEach((e,i)=>{const name=code.slice(e.start,e.end);params.push(name);value+='{'+name+'}'+(node.quasis[i+1].value.cooked ?? node.quasis[i+1].value.raw);});
    return {template:value,params};
  }
  if (node.type==='BinaryExpression' && node.operator==='+') {
    const a=template(node.left,code,constants),b=template(node.right,code,constants); return {template:a.template+b.template,params:[...a.params,...b.params]};
  }
  const name=code.slice(node.start,node.end);return {template:'{'+name+'}',params:[name]};
}
function children(node) { const out=[]; for(const [key,value] of Object.entries(node)) { if(['loc','start','end'].includes(key))continue; if(Array.isArray(value)) { for(const child of value) if(child?.type)out.push(child); } else if(value?.type)out.push(value); } return out; }
function walk(node,fn,ancestors=[]) { if(!node?.type)return; fn(node,ancestors); for(const child of children(node))walk(child,fn,[...ancestors,node]); }
const source = (file,node) => ({file,line:node.loc.start.line,column:node.loc.start.column+1});
// Only prove a terminator when every path in this small syntactic shape returns.
function definitelyReturns(node) {
  if (!node) return false;
  if (node.type==='ReturnStatement' || node.type==='ThrowStatement') return true;
  if (node.type==='BlockStatement') return node.body.length>0 && definitelyReturns(node.body.at(-1));
  if (node.type==='IfStatement') return Boolean(node.alternate) && definitelyReturns(node.consequent) && definitelyReturns(node.alternate);
  return false;
}

const conditionText = (ancestors,code) => ancestors.flatMap((n,i)=>{
  const child=ancestors[i+1];
  if(n.type==='IfStatement') return [(child===n.alternate?'!':'')+'('+code.slice(n.test.start,n.test.end)+')'];
  if(n.type==='ConditionalExpression') return [(child===n.alternate?'!':'')+'('+code.slice(n.test.start,n.test.end)+')'];
  if(n.type==='SwitchCase') return [n.test?'case '+code.slice(n.test.start,n.test.end):'default'];
  if(n.type==='BlockStatement' && child) {
    const index=n.body.indexOf(child); if(index<0)return [];
    return n.body.slice(0,index).filter(p=>p.type==='IfStatement' && !p.alternate &&
      (p.consequent.type==='ReturnStatement' || (p.consequent.type==='BlockStatement' && p.consequent.body.at(-1)?.type==='ReturnStatement')))
      .map(p=>'!('+code.slice(p.test.start,p.test.end)+')');
  }
  return [];
});
const literalPattern = value => value?.params?.length ? value.template.replace(/\{[^}]+\}/g,'*') : value?.template;
function fileList(root) {
  const dir=join(root,'src','learning');
  return ['src/telegram.mjs','src/telegram-course.mjs','src/sandbox-server.mjs','src/course.mjs','src/course-release.mjs','src/release-media.mjs',
    ...readdirSync(dir).filter(x=>x.endsWith('.mjs')).map(x=>'src/learning/'+x)].sort();
}
export function buildNavigationSnapshot({root=resolve(dirname(fileURLToPath(import.meta.url)),'../..')}={}) {
  root=resolve(root); const files=fileList(root), sourceHashes={}, diagnostics=[], messages=[],actions=[],outcomes=[],inbound=[],effects=[];
  const groups=[{id:'learning',parentId:null,title:'Learning',mode:'learning'},{id:'legacy',parentId:null,title:'Legacy / preview / sandbox',mode:'legacy'},{id:'transport',parentId:null,title:'Telegram transport',mode:'transport'}];
  const parsed=[]; let inventoriedSites=0; const siteCounts={messageSites:0,buttonCallSites:0,buttonObjectSites:0,handlerSites:0,transportSites:0,inboundSites:0};const ids=new Map();
  function stable(prefix,file,node,code) {const base=prefix+':'+short(file+'\0'+code.slice(node.start,node.end).replace(/\s+/g,' '));const count=ids.get(base)??0;ids.set(base,count+1);return count?base+':'+count:base;}
  for(const file of files) {
    let code;try {code=readFileSync(join(root,file),'utf8');}catch(e){diagnostics.push({kind:'missing-file',source:{file},detail:e.message});continue;}
    sourceHashes[file]=hash(code); try {parsed.push({file,code,ast:parse(code,{ecmaVersion:'latest',sourceType:'module',locations:true})});}
    catch(e){diagnostics.push({kind:'parse-error',source:{file,line:e.loc?.line,column:e.loc?.column},detail:e.message});}
  }
  const common=new Map(), constants=new Map();
  for (const unit of parsed) for (const declaration of unit.ast.body) {
    if(declaration.type!=='ExportNamedDeclaration' || declaration.declaration?.type!=='VariableDeclaration')continue;
    for(const v of declaration.declaration.declarations)if(v.id.type==='Identifier' && v.init?.type==='Literal' && typeof v.init.value==='string')constants.set(v.id.name,v.init.value);
  }
  for(const unit of parsed.filter(u=>u.file==='src/learning/ui.mjs')) walk(unit.ast,n=>{if(n.type==='VariableDeclarator'&&n.id.type==='Identifier'&&n.init)common.set(n.id.name,{node:n.init,code:unit.code,file:unit.file});});
  const handlers=[];
  for(const {file,code,ast} of parsed) {
    const groupId=file.startsWith('src/learning/')?'learning':file==='src/telegram.mjs'?'transport':'legacy';
    const vars=new Map(common), functions=new Map(), regexAliases=new Map();
    const localConstants=new Map(constants);
    for (const declaration of ast.body) { const d=declaration.type==='ExportNamedDeclaration'?declaration.declaration:declaration; if(d?.type==='VariableDeclaration' && d.kind==='const') for(const v of d.declarations) if(v.id.type==='Identifier' && v.init?.type==='Literal' && typeof v.init.value==='string') localConstants.set(v.id.name,v.init.value); else if(v.id.type==='Identifier' && v.init?.type==='TemplateLiteral' && v.init.expressions.length===0) localConstants.set(v.id.name,v.init.quasis[0].value.cooked); }
    walk(ast,n=>{if(n.type==='VariableDeclarator'&&n.id.type==='Identifier'&&n.init)vars.set(n.id.name,{node:n.init,code,file}); if(n.type==='FunctionDeclaration'&&n.id)functions.set(n.id.name,n); if(n.type==='VariableDeclarator'&&n.id.type==='Identifier'&&['ArrowFunctionExpression','FunctionExpression'].includes(n.init?.type))functions.set(n.id.name,n.init);});
    for(const imp of ast.body.filter(n=>n.type==='ImportDeclaration' && n.source.value==='./ui.mjs'))for(const spec of imp.specifiers)if(common.has(spec.imported?.name))vars.set(spec.local.name,common.get(spec.imported.name));
    const actionPrefixes=new Set();
    walk(ast,n=>{if(n.type==='Literal'&&typeof n.value==='string'){const match=n.value.match(/^([a-z][a-z-]*):/);if(match)actionPrefixes.add(match[1]);}});
    const operationAfterPrefix=/\[\s*,\s*operation/.test(code);

    walk(ast,n=>{
      if(n.type!=='VariableDeclarator'||n.id.type!=='Identifier'||n.init?.type!=='CallExpression'||exprName(n.init.callee.property)!=='exec'||exprName(n.init.arguments[0])!=='action')return;
      const pattern=n.init.callee.object?.regex?.pattern;if(!pattern)return;
      const alternative=pattern.match(/^\^\(([^)]+)\):/), prefix=pattern.match(/^\^([a-z_-]+):/);
      if(alternative)regexAliases.set(n.id.name,alternative[1].split('|').map(part=>part+':*'));
      else if(prefix)regexAliases.set(n.id.name,[prefix[1]+':*']);
    });
    function resolveButton(node,seen=new Set()) {
      if(!node)return;
      if(node.type==='Identifier'&&!seen.has(node.name)&&vars.has(node.name)) {seen.add(node.name);const v=vars.get(node.name);return resolveButtonFrom(v.node,v.code,v.file,seen);}
      return resolveButtonFrom(node,code,file,seen);
    }
    function resolveButtonFrom(node,c,f,seen) {
      if(node?.type==='Identifier'&&!seen.has(node.name)&&vars.has(node.name)){seen.add(node.name);const v=vars.get(node.name);return resolveButtonFrom(v.node,v.code,v.file,seen);}
      if(node?.type==='CallExpression'&&exprName(node.callee)==='button')return {label:template(node.arguments[0],c,constants),payload:template(node.arguments[1],c,constants),payloadNode:node.arguments[1],kind:'callback',node,file:f,code:c};
      if(node?.type==='ObjectExpression') {const text=property(node,'text');const cb=property(node,'callback_data'),url=property(node,'url'),copy=property(node,'copy_text');if(text&&(cb||url||copy))return {label:template(text,c,constants),payload:template(cb||url||property(copy,'text'),c,constants),payloadNode:cb||url||property(copy,'text'),kind:cb?'callback':url?'url':'copy',node,file:f,code:c};}
    }
    function variants(node,c,seen=new Set(),bounded=new Map()) {
      if(node?.type==='Identifier'&&bounded.has(node.name))return bounded.get(node.name).map(value=>({template:value,params:[],when:[`${node.name} === ${JSON.stringify(value)}`]}));
      if(node?.type==='MemberExpression'&&node.computed&&node.object.type==='ObjectExpression'){const key=c.slice(node.property.start,node.property.end);return node.object.properties.flatMap(p=>variants(p.value,c,seen,bounded).map(v=>({...v,when:[`${key} === ${JSON.stringify(p.key.name??p.key.value)}`,...v.when]})));}
      if(node?.type==='Identifier' && c===code && !seen.has(node.name)) {
        const declaration=vars.get(node.name); const value=declaration?.node;
        if(declaration?.file===file && ['Literal','TemplateLiteral','ConditionalExpression','BinaryExpression','MemberExpression'].includes(value?.type)) {const next=new Set(seen);next.add(node.name);return variants(value,c,next,bounded);}
      }
      if(node?.type==='ConditionalExpression') {
        const test=c.slice(node.test.start,node.test.end);
        return [...variants(node.consequent,c,seen,bounded).map(v=>({...v,when:[test,...v.when]})),
          ...variants(node.alternate,c,seen,bounded).map(v=>({...v,when:['!('+test+')',...v.when]}))];
      }
      if(node?.type==='BinaryExpression' && node.operator==='+') {
        const left=variants(node.left,c,seen,bounded),right=variants(node.right,c,seen,bounded);
        if(left.length*right.length<=16)return left.flatMap(a=>right.map(b=>({template:a.template+b.template,params:[...a.params,...b.params],when:[...a.when,...b.when]})));
      }
      return [{...template(node,c,constants),when:[]}];
    }
    function keyboard(screenNode,args,context=[]) {
      const owner=[...context].reverse().find(n=>["FunctionDeclaration","FunctionExpression","ArrowFunctionExpression"].includes(n.type));
      const bounded=new Map();
      for(const ancestor of context)if(ancestor.type==='IfStatement'){
        const values=[...code.slice(ancestor.test.start,ancestor.test.end).matchAll(/\b(op|operation)\s*===?\s*['"]([^'"]+)['"]/g)];
        if(values.length>1 && values.every(m=>m[1]===values[0][1]))bounded.set(values[0][1],values.map(m=>m[2]));
      }
      const output=[];
      function row(node,r,when=[],repeat=null) {
        if(!node)return;
        if(node.type==='ArrayExpression'){node.elements.forEach((item,col)=>item&&buttonNode(item,r,col,when,repeat));return;}
        if(node.type==='ObjectExpression'&&property(node,'text')){buttonNode(node,r,0,when,repeat);return;}
        if(node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&['filter','slice'].includes(exprName(node.callee.property))){row(node.callee.object,r,[...when,code.slice(node.start,node.end)],repeat);return;}
        if(node.type==='CallExpression'&&functions.has(exprName(node.callee))){const fn=functions.get(exprName(node.callee));const body=fn.body.type==='BlockStatement'?fn.body.body.find(x=>x.type==='ReturnStatement')?.argument:fn.body;if(body?.type==='ArrayExpression'){body.elements.forEach((item,i)=>row(item,r==null?null:r+i,[...when,`фабрика ${exprName(node.callee)}`],repeat));return;}}
        if(node.type==='LogicalExpression'||node.type==='ConditionalExpression'){const cond=code.slice(node.test?.start??node.left.start,node.test?.end??node.left.end);row(node.type==='LogicalExpression'?node.right:node.consequent,r,[...when,cond],repeat);if(node.type==='ConditionalExpression')row(node.alternate,r,[...when,'!('+cond+')'],repeat);return;}
        if(node.type==='SpreadElement'){row(node.argument,r,when,repeat);return;}
        if(node.type==='MemberExpression'&&!node.computed&&node.object.type==='Identifier'){const value=vars.get(node.object.name)?.node;const part=property(value,node.property.name);if(part?.type==='ArrayExpression'){part.elements.forEach((item,i)=>row(item,r==null?null:r+i,when,repeat));return;}}
        if(node.type==='Identifier' && owner) {
          const declaration=vars.get(node.name)?.node; if(declaration && ['ArrayExpression','LogicalExpression','ConditionalExpression'].includes(declaration.type)){row(declaration,r,when,repeat);return;}
          let found=false;
          walk(owner,(candidate,ancestors)=>{
            if(candidate.start>=screenNode.start)return;
            if(candidate.type==='VariableDeclarator' && candidate.id.type==='Identifier' && candidate.id.name===node.name && candidate.init?.type==='ArrayExpression') {
              found=true;candidate.init.elements.forEach((item,i)=>row(item,r+i,when,repeat));
            } else if(candidate.type==='VariableDeclarator' && candidate.id.type==='Identifier' && candidate.id.name===node.name && candidate.init?.type==='CallExpression' && exprName(candidate.init.callee).endsWith('.map')) { found=true;row(candidate.init,r,when,repeat); }
            if(candidate.type==='CallExpression' && candidate.callee.type==='MemberExpression' && exprName(candidate.callee.object)===node.name && exprName(candidate.callee.property)==='push') {
              found=true;for(const item of candidate.arguments)row(item,null,[...when,...conditionText([...ancestors,candidate],code)],'dynamic rows');
            }
          });
          if(found)return;
        }
        if(node.type==='CallExpression'&&exprName(node.callee).endsWith('.map')){const fn=node.arguments[0]; const body=fn?.body?.type==='BlockStatement'?fn.body.body.find(x=>x.type==='ReturnStatement')?.argument:fn?.body;if(body?.type==='ArrayExpression')row(body,r,when,code.slice(node.callee.object.start,node.callee.object.end));else if(body)buttonNode(body,r,0,when,code.slice(node.callee.object.start,node.callee.object.end));return;}
        diagnostics.push({kind:'dynamic-keyboard-row',source:source(file,node),detail:code.slice(node.start,node.end)});
      }
      function buttonNode(node,r,c,when,repeat) {
        if(node.type==='Literal' && node.value==null)return;
        if(node.type==='Identifier' && vars.has(node.name)) {const value=vars.get(node.name).node;if(['ArrayExpression','LogicalExpression','ConditionalExpression'].includes(value?.type)){row(value,r,when,repeat);return;}}
        if(node.type==='CallExpression'&&functions.has(exprName(node.callee))) {
          const fn=functions.get(exprName(node.callee));let found=false;
          walk(fn.body,(part,ancestors)=>{if(part.type==='ReturnStatement'&&part.argument) {found=true;buttonNode(part.argument,r,c,[...when,...conditionText(ancestors,code)],repeat);}});
          if(found)return;
        }
        if(node.type==='ArrayExpression'){row(node,r,when,repeat);return;}
        if(node.type==='CallExpression'&&exprName(node.callee).endsWith('.map')){const fn=node.arguments[0];const body=fn?.body?.type==='BlockStatement'?fn.body.body.find(x=>x.type==='ReturnStatement')?.argument:fn?.body;if(body){buttonNode(body,r,c,when,code.slice(node.callee.object.start,node.callee.object.end));return;}}
        if(node.type==='LogicalExpression'||node.type==='ConditionalExpression'){const cond=code.slice(node.test?.start??node.left.start,node.test?.end??node.left.end);buttonNode(node.type==='LogicalExpression'?node.right:node.consequent,r,c,[...when,cond],repeat);if(node.type==='ConditionalExpression')buttonNode(node.alternate,r,c,[...when,'!('+cond+')'],repeat);return;}
        const b=resolveButton(node); if(!b){diagnostics.push({kind:'dynamic-button',source:source(file,node),detail:code.slice(node.start,node.end)});return;}
        const options=b.kind==='callback' ? variants(b.payloadNode,b.code,new Set(),bounded) : [{...b.payload,when:[]}];
        for(const option of options) {
          const id=stable('button',file,node,code), actionId=b.kind==='callback'?'action:'+short(id):null;
          output.push({id,row:r,column:c,repeat,when:[...when,...option.when],label:b.label,kind:b.kind,payloadTemplate:option.template,actionId,sources:[source(file,node),...((b.file!==file || b.node!==node)?[source(b.file,b.node)]:[])]});
          if(actionId)actions.push({id:actionId,originButtonId:id,inputPattern:literalPattern(option),sources:[source(file,node)]});
        }
      }
      args.forEach((a,i)=>row(a,i));return output;
    }
    function markup(node,context) {
      if(!node)return {rows:[],known:true};
      let value=node, guards=[];
      if(value.type==='Identifier')value=vars.get(value.name)?.node;
      if(value?.type==='CallExpression' && functions.has(exprName(value.callee))) {
        const fn=functions.get(exprName(value.callee));let body=fn.body.type==='BlockStatement'?fn.body.body.find(n=>n.type==='ReturnStatement')?.argument:fn.body;
        if(body?.type==='ConditionalExpression'){guards.push(code.slice(body.test.start,body.test.end));body=body.consequent;}
        value=body;
      }
      const rows=property(value,'inline_keyboard');
      if(rows?.type==='ArrayExpression'){const buttons=keyboard(value,rows.elements,context);for(const b of buttons)b.when.push(...guards);return {rows:buttons,known:true};}
      return {rows:[],known:false};
    }
    walk(ast,(node,ancestors)=>{
      const nearest=[...ancestors].reverse().find(n=>['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(n.type));
      const owner=nearest?.id?.name??null; const conditions=conditionText([...ancestors,node],code);
      if(node.type==='CallExpression'&&exprName(node.callee)==='button')siteCounts.buttonCallSites++;
      if(node.type==='ObjectExpression'&&(property(node,'callback_data')||property(node,'copy_text')||property(node,'url'))&&property(node,'text'))siteCounts.buttonObjectSites++;
      if(node.type==='CallExpression'&&exprName(node.callee)==='screen') {
        inventoriedSites++;siteCounts.messageSites++;const id=stable('message',file,node,code);const text=template(node.arguments[0],code,localConstants);
        messages.push({id,groupId,modes:groupId==='learning'?['learning']:groupId==='legacy'?['preview','sandbox']:['learning','preview','sandbox'],content:{...text,parseMode:'plain',kind:'text'},keyboard:keyboard(node,node.arguments.slice(1),ancestors),conditions,sources:[source(file,node)],_owner:owner,_functionStart:nearest?.start,_directReturn:ancestors.at(-1)?.type==='ReturnStatement' && ancestors.at(-1).argument===node,_start:node.start,_end:node.end});
      }
      if(node.type==='ReturnStatement'&&owner!=='screen'&&node.argument?.type==='ObjectExpression'&&property(node.argument,'text')&&!property(node.argument,'callback_data')) {
        inventoriedSites++;siteCounts.messageSites++;const id=stable('message',file,node,code); const text=template(property(node.argument,'text'),code,constants);
        const keys=markup(property(node.argument,'reply_markup'),ancestors);
        messages.push({id,groupId,modes:groupId==='learning'?['learning']:groupId==='legacy'?['preview','sandbox']:['learning','preview','sandbox'],content:{...text,parseMode:'plain',kind:'text'},keyboard:keys.rows,conditions,sources:[source(file,node)],_owner:owner,_start:node.start,_end:node.end});
        if(!keys.known)diagnostics.push({kind:'dynamic-markup',source:source(file,node),detail:'reply_markup требует разрешения'});
      }
      if(file==='src/telegram.mjs' && node.type==='CallExpression' && exprName(node.callee)==='upload.set' && node.arguments[0]?.value==='rich_message') {
        const object=node.arguments[1]?.arguments?.[0], blocks=property(object,'blocks');
        if(blocks?.type==='ArrayExpression') {
          const textParts=[], rows=[];
          for(const block of blocks.elements) {
            const type=property(block,'type')?.value;
            if(['heading','paragraph'].includes(type) && property(block,'text'))textParts.push(template(property(block,'text'),code,constants));
            if(type==='buttons' && property(block,'buttons')?.type==='ArrayExpression')rows.push(property(block,'buttons'));
          }
          const id=stable('message',file,object,code);inventoriedSites++;siteCounts.messageSites++;
          messages.push({id,groupId:'transport',modes:['preview','sandbox'],content:{template:textParts.map(p=>p.template).join('\n'),params:textParts.flatMap(p=>p.params),parseMode:'plain',kind:'rich-message'},
            keyboard:keyboard(object,rows,ancestors),conditions,sources:[source(file,object)],_owner:owner,_start:object.start,_end:object.end});
          handlers.push({file,node,scope:object,patterns:['richdemo'],condition:'action === "richdemo" && !release',source:source(file,node),targets:[id]});
        }
      }
      if(node.type==='CallExpression' && ['sendText','editScreen','showVideo'].includes(exprName(node.callee))) {
        const obj=node.arguments.find(arg=>arg?.type==='ObjectExpression' && property(arg,'text'));
        if(obj) {
          inventoriedSites++;siteCounts.messageSites++; const id=stable('message',file,obj,code); const text=template(property(obj,'text'),code,constants);
          const keys=markup(property(obj,'reply_markup'),ancestors);
          messages.push({id,groupId,modes:groupId==='learning'?['learning']:groupId==='legacy'?['preview','sandbox']:['learning','preview','sandbox'],content:{...text,parseMode:'plain',kind:'text'},keyboard:keys.rows,conditions,sources:[source(file,obj)],_owner:owner,_start:obj.start,_end:obj.end});
          if(!keys.known)diagnostics.push({kind:'dynamic-markup',source:source(file,obj),detail:'reply_markup требует разрешения'});
        }
      }
      if(node.type==='AssignmentExpression' && exprName(node.left)==='answer.text') {
        inventoriedSites++;siteCounts.messageSites++;const id=stable('message',file,node,code);const text=template(node.right,code,constants);
        messages.push({id,groupId,modes:groupId==='learning'?['learning']:groupId==='legacy'?['preview','sandbox']:['learning','preview','sandbox'],content:{...text,parseMode:'plain',kind:'callback-answer'},keyboard:[],conditions,sources:[source(file,node)],_owner:owner,_start:node.start,_end:node.end});
      }
      if(node.type==='ReturnStatement' && property(node.argument,'paymentRequest')) {
        inventoriedSites++;siteCounts.transportSites++;effects.push({id:stable('effect',file,node,code),kind:'delegate-payment-request',conditions,sources:[source(file,node)],_start:node.start,_end:node.end});
      }
      if(node.type==='CallExpression') {
        const method=node.arguments[0]?.value;
        const name=exprName(node.callee);
        const known=['sendMessage','editMessageText','deleteMessage','sendVideo','sendDocument','sendRichMessage','answerCallbackQuery'].includes(method) ? method :
          (name==='enqueue'||name.endsWith('.enqueue')) ? 'enqueue' :
          ({sendText:'send',editScreen:'edit',showVideo:'media',retire:'retire'})[name];
        if(known) { inventoriedSites++;siteCounts.transportSites++;effects.push({id:stable('effect',file,node,code),kind:known,conditions,sources:[source(file,node)],_start:node.start,_end:node.end}); }
      }
      if(node.type==='IfStatement'||node.type==='SwitchCase') {
        const test=node.type==='IfStatement'?node.test:node.test; if(!test)return; const raw=code.slice(test.start,test.end);
        const exact=[...raw.matchAll(/(?:action\s*===?\s*['"]([^'"]+)['"]|['"]([^'"]+)['"]\s*===?\s*action)/g)].map(m=>m[1]??m[2]);
        const prefixes=[...raw.matchAll(/action\.startsWith\(['"]([^'"]+)['"]\)/g)].map(m=>m[1]+'*');
        const alias=node.type==='IfStatement' && test.type==='Identifier' ? regexAliases.get(test.name)??[] : [];
        const concatenated=[...raw.matchAll(/action\s*===?\s*['"]([^'"]+)['"]\s*\+/g)].map(m=>m[1]+'*');
        const includes=[...raw.matchAll(/\[([^\]]+)\]\.includes\(action\)/g)].flatMap(m=>[...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(x=>x[1]));
        const operationPrefixes=[...raw.matchAll(/(?:op|operation)\.startsWith\(['"]([^'"]+)['"]\)/g)].map(m=>m[1]+'*:*');
        const operations=[...raw.matchAll(/(?:op|operation)\s*===?\s*['"]([^'"]+)['"]/g)].flatMap(m=>operationAfterPrefix?[...actionPrefixes].map(prefix=>prefix+':'+m[1]+':*'):[m[1],m[1]+':*']);
        const operationIncludes=[...raw.matchAll(/\[([^\]]+)\]\.includes\(op\)/g)].flatMap(m=>[...m[1].matchAll(/['"]([^'"]+)['"]/g)].flatMap(x=>[x[1],x[1]+':*']));
        const regexAction=[];walk(test,n=>{if(n.type!=='CallExpression'||exprName(n.callee.property)!=='test'||exprName(n.arguments[0])!=='action')return;const p=n.callee.object?.regex?.pattern;if(!p)return;const parts=p.match(/^\^([a-z-]+):\(([^)]+)\)/);if(parts)regexAction.push(...parts[2].split('|').map(v=>parts[1]+':'+v));const lead=p.match(/^\^([a-z-]+):([a-z-]+):/);if(lead)regexAction.push(lead[1]+':'+lead[2]+':*');});
        const switchAction=node.type==='SwitchCase'&&ancestors.some(a=>a.type==='SwitchStatement'&&exprName(a.discriminant)==='action')&&test.type==='Literal'?[String(test.value)]:[];
        const patterns=[...exact,...prefixes,...operations,...switchAction,...includes,...alias,...concatenated,...operationIncludes,...regexAction,...operationPrefixes];if(!patterns.length)return;
        let scope=node.type==='IfStatement'?node.consequent:node;
        if(node.type==='SwitchCase' && !node.consequent.length) { const parent=ancestors.at(-1); const index=parent.cases.indexOf(node); scope=parent.cases.slice(index+1).find(item=>item.consequent.length) ?? node; }
        siteCounts.handlerSites++;handlers.push({file,node,scope,patterns,condition:raw,source:source(file,node),functionStart:nearest?.start,block:[...ancestors].reverse().find(a=>a.type==='BlockStatement'&&a.body.includes(node))});
      }
    });
    if(file==='src/telegram.mjs') {
      const screens=vars.get('screens')?.node;
      for(const entry of screens?.properties ?? []) {
        const obj=entry.value, text=property(obj,'text'); if(!text)continue;
        const markup=property(obj,'reply_markup'); let actual=markup;
        if(markup?.type==='Identifier')actual=vars.get(markup.name)?.node;
        const rows=property(actual,'inline_keyboard');
        const id=stable('message',file,obj,code), name=entry.key.name ?? entry.key.value;
        inventoriedSites++;siteCounts.messageSites++;
        messages.push({id,groupId:'legacy',modes:['legacy'],content:{...template(text,code,constants),parseMode:'plain',kind:'text'},
          keyboard:rows?.type==='ArrayExpression'?keyboard(obj,rows.elements):[],conditions:['legacy fallback'],sources:[source(file,obj)],_start:obj.start,_end:obj.end});
        if(!rows)diagnostics.push({kind:'dynamic-markup',source:source(file,obj),detail:'legacy reply_markup unresolved'});
        handlers.push({file,node:entry,scope:obj,patterns:[name],condition:'legacy fallback',source:source(file,entry),targets:[id]});
      }
    }
    // Helper returns can be resolved only within an explicitly matched branch.
    for(const handler of handlers.filter(h=>h.file===file&&!h.targets)) {
      const targets=new Set(messages.filter(m=>m.sources[0].file===file&&m._start>=handler.scope.start&&m._end<=handler.scope.end).map(m=>m.id));
      handler.targetWhens=new Map([...targets].map(id=>[id,[[]]]));
      handler.directTargets=new Set(messages.filter(m=>targets.has(m.id)&&m._directReturn&&m._functionStart===handler.functionStart).map(m=>m.id));
      handler.fallthrough=handler.scope.type==='ReturnStatement'&&!handler.scope.argument;
      walk(handler.scope,(n,ancestors)=>{if(n.type!=='ReturnStatement'||!n.argument)return;
        walk(n.argument,(call,callAncestors)=>{if(call.type!=='CallExpression')return;const fn=functions.get(exprName(call.callee));if(!fn)return;
          const guards=[...conditionText([...ancestors,n],code),...conditionText([...callAncestors,call],code)];
          for(const m of messages)if(m.sources[0].file===file&&m._start>=fn.start&&m._end<=fn.end){targets.add(m.id);const list=handler.targetWhens.get(m.id)??[];list.push(guards);handler.targetWhens.set(m.id,list);}
        });
      });
      if(!targets.size && handler.block && !definitelyReturns(handler.scope)) {
        const index=handler.block.body.indexOf(handler.node);
        const tail=handler.block.body.slice(index+1);
        const next=tail.find(item=>item.type==='ReturnStatement');
        if(next?.argument) {
          walk(next.argument,call=>{if(call.type!=='CallExpression')return;const fn=functions.get(exprName(call.callee));if(!fn)return;
            for(const m of messages)if(m.sources[0].file===file&&m._start>=fn.start&&m._end<=fn.end){targets.add(m.id);const list=handler.targetWhens.get(m.id)??[];list.push(['последующее выполнение достигло return']);handler.targetWhens.set(m.id,list);}
          });
        }
      }
      handler.targets=[...targets];
      const related=new Set(effects.filter(e=>e.sources[0].file===file&&e._start>=handler.scope.start&&e._end<=handler.scope.end).map(e=>e.id));
      walk(handler.scope,n=>{if(n.type!=='ReturnStatement'||n.argument?.type!=='CallExpression')return;const fn=functions.get(exprName(n.argument.callee));if(!fn)return;for(const e of effects)if(e.sources[0].file===file&&e._start>=fn.start&&e._end<=fn.end)related.add(e.id);});
      handler.effects=[...related];
    }
    walk(ast,(node,ancestors)=>{
      if(file==='src/telegram.mjs' && node.type==='Literal'&&((node.regex&&(/start|child_|go_|feedback/.test(node.regex.pattern))) || (typeof node.value==='string'&&(/^\/(start|help|menu)(\s|$)/.test(node.value)||/^go_|^child_|^src_/.test(node.value))))) inbound.push({id:stable('inbound',file,node,code),pattern:node.regex ? '/'+node.regex.pattern+'/'+node.regex.flags : node.value,_regex:node.regex?.pattern,kind:node.regex ? (/child_|go_/.test(node.regex.pattern)?'deep-link':'command') : node.value.startsWith('/')?'command':'deep-link',conditions:conditionText([...ancestors,node],code),sources:[source(file,node)]});
    });
  }
  siteCounts.inboundSites=inbound.length;
  const matches=(pattern,handler)=>pattern===handler || (handler.endsWith('*')&&pattern.startsWith(handler.slice(0,-1))) || (pattern.endsWith('*')&&handler.endsWith('*')&&pattern.slice(0,-1).startsWith(handler.slice(0,-1)));
  for(const action of actions){const actionGroup=action.sources[0].file.startsWith('src/learning/')?'learning':'legacy';const matchesFound=handlers.filter(h=>(h.file.startsWith('src/learning/')?'learning':'legacy')===actionGroup && h.patterns.some(p=>matches(action.inputPattern,p)));if(!matchesFound.length){diagnostics.push({kind:'unresolved-action',source:action.sources[0],detail:action.inputPattern});outcomes.push({id:'outcome:'+short(action.id+':unknown'),actionId:action.id,when:[],targetMessageIds:[],effects:[],result:'unknown',certainty:'unknown',evidence:{kind:'unresolved',sources:action.sources},sources:action.sources});continue;}
    for(const h of matchesFound){
      if(!h.targets.length && !h.effects?.length){const id='outcome:'+short(action.id+JSON.stringify(h.source));outcomes.push({id,actionId:action.id,when:[h.condition],targetMessageIds:[],effects:[],result:h.fallthrough?'no_message':'unknown',certainty:h.fallthrough?'direct':'unknown',evidence:{kind:h.fallthrough?'bare-return':'unresolved',sources:[h.source]},sources:[h.source]});if(!h.fallthrough)diagnostics.push({kind:'unresolved-outcome',source:h.source,detail:action.inputPattern});}
      for(const effectId of h.effects??[]){const effect=effects.find(e=>e.id===effectId);const id='outcome:'+short(action.id+JSON.stringify(h.source)+effectId);outcomes.push({id,actionId:action.id,when:[h.condition,...effect.conditions],targetMessageIds:[],effects:[effectId],result:'effect',certainty:'inferred',evidence:{kind:'source-effect',sources:[h.source,...effect.sources]},sources:[h.source,...effect.sources]});}
      for(const target of h.targets){const m=messages.find(x=>x.id===target);for(const guards of h.targetWhens?.get(target)??[[]]){const id='outcome:'+short(action.id+JSON.stringify(h.source)+target+JSON.stringify(guards));outcomes.push({id,actionId:action.id,when:[...(h.file.startsWith('src/learning/')?['предыдущие обработчики не вернули экран']:[]),h.condition,...guards,...m.conditions.filter(c=>h.node.type!=='SwitchCase'||!c.startsWith('case '))],targetMessageIds:[target],effects:[],result:'message',certainty:h.directTargets?.has(target)&&guards.length===0?'direct':'inferred',evidence:{kind:h.directTargets?.has(target)&&guards.length===0?'source-return':'resolved-helper-or-fallback',sources:[h.source,...m.sources]},sources:[h.source,...m.sources]});}}
    }}
  for(const entry of inbound) {
    const pattern=entry._regex ?? ''; let commands=[];
    const alt=pattern.match(/^\^\\\/\(([^)]+)\)/) ?? pattern.match(/^\^go_\(([^)]+)\)/);
    if(alt) commands=alt[1].split('|');
    else if(pattern.startsWith('^child_'))commands=['child-start'];
    else if(pattern.startsWith('^\\/feedback'))commands=['decline-message'];
    const learning=entry.conditions.includes('(learning)');
    entry.routes=[];
    for(const actionPattern of commands) {
      const candidates=handlers.filter(h=>(h.file.startsWith('src/learning/')?'learning':'legacy')===(learning?'learning':'legacy') && h.patterns.some(p=>matches(actionPattern,p)));
      const linked=candidates.filter(h=>h.targets?.length);
      if(!linked.length){entry.routes.push({actionPattern,targetMessageIds:[],when:entry.conditions,result:'unknown',certainty:'unknown',evidence:{kind:'unresolved',sources:entry.sources}});diagnostics.push({kind:'unresolved-inbound',source:entry.sources[0],detail:actionPattern});continue;}
      for(const h of linked)for(const id of h.targets) {
        const message=messages.find(m=>m.id===id);
        for(const guards of h.targetWhens?.get(id)??[[]]) {
          entry.routes.push({actionPattern,targetMessageIds:[id],when:[...entry.conditions,h.condition,...guards,...message.conditions.filter(c=>h.node.type!=='SwitchCase'||!c.startsWith('case '))],result:'message',certainty:'inferred',evidence:{kind:'command-dispatch',sources:[...entry.sources,h.source,...message.sources]},sources:[h.source,...message.sources]});
        }
      }
    }
    entry.targetMessageIds=[...new Set(entry.routes.flatMap(route=>route.targetMessageIds))];
    entry.result=entry.targetMessageIds.length?'partial':'unknown';
    if(!commands.length)diagnostics.push({kind:'unresolved-inbound',source:entry.sources[0],detail:entry.pattern});
    delete entry._regex;
  }
  for(const m of messages) { m.incomingOutcomeIds=outcomes.filter(o=>o.targetMessageIds.includes(m.id)).map(o=>o.id); m.outboundActionIds=m.keyboard.map(b=>b.actionId).filter(Boolean); }
  for(const d of diagnostics)d.classification = d.kind==='unresolved-action' && d.source.file==='src/telegram.mjs' && d.detail==='*' ? 'runtime-parametric' : 'analyzer-unresolved';
  for(const m of messages){delete m._owner;delete m._functionStart;delete m._directReturn;delete m._start;delete m._end;}
  for(const e of effects){delete e._start;delete e._end;}
  return {schemaVersion:1,groups,messages,actions,outcomes,inbound,effects,sourceHashes,completeness:{files:files.length,inventoriedSites:actions.length,resolvedSites:new Set(outcomes.filter(o=>o.targetMessageIds.length).map(o=>o.actionId)).size,metricScope:'callback instances with at least one statically linked message; not proof of full branch coverage',siteCounts,sourceSites:inventoriedSites,runtimeParametric:diagnostics.filter(d=>d.classification==='runtime-parametric').length,analyzerUnresolved:diagnostics.filter(d=>d.classification==='analyzer-unresolved').length,unresolved:diagnostics}};
}
