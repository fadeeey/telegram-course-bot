export const textOf=value=>typeof value==='string'?value:value?.template??JSON.stringify(value??'');
export function isBack(button){return /назад|back/i.test(textOf(button.label)+' '+(button.payloadTemplate||''));}
// A line exists only for a resolved target and originates at the exact button port.
export function navigationEdges(messages,outcomes,{hideBack=false,collapsed={}}={}){
  const ids=new Set(messages.map(m=>m.id)), groups=new Map(messages.map(m=>[m.id,m.groupId||'ungrouped'])), edges=[];
  for(const m of messages) for(const b of m.keyboard||[]){if(collapsed[groups.get(m.id)]||(hideBack&&isBack(b)))continue;
    for(const o of outcomes) if(o.actionId===b.actionId)for(const target of o.targetMessageIds||[]){if(!ids.has(target)||collapsed[groups.get(target)])continue;edges.push({id:`${m.id}:${b.id}:${o.id}:${target}`,source:m.id,sourceHandle:b.id,target,targetHandle:'in'});}}
  return edges;
}
export function elkPoints(edge,offset={x:0,y:0}){
  return (edge?.sections||[]).flatMap(section=>[section.startPoint,...(section.bendPoints||[]),section.endPoint].filter(Boolean).map(p=>({x:p.x+offset.x,y:p.y+offset.y})));
}
// Remove non-format tags and every attribute before inert DOM parsing.
export function sanitizeMarkup(value){
  return String(value).replace(/<(script|style|iframe|object)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'').replace(/<[^>]*>/g,tag=>{
    const match=/^<\s*(\/?)\s*(b|strong|i|em|u|s|del|code|pre|br|p|blockquote)\b[^>]*>$/i.exec(tag);
    return match?`<${match[1]}${match[2].toLowerCase()}>`:'';
  });
}

// The learning /start entry is selected through provenance of the dialog's start case.
export function startRoute(snapshot,mode='learning'){
  const inbound=(snapshot.inbound||[]).filter(x=>x.kind==='command'&&(x.conditions||[]).some(c=>c.includes(`(${mode})`)));
  const routes=inbound.flatMap(x=>x.routes||[]).filter(r=>r.actionPattern==='start');
  const preferred=routes.find(r=>(r.sources||[]).some(s=>s.file==='src/learning/dialog.mjs')&&(r.when||[]).some(c=>c==='"start"'));
  return {routes,preferred:preferred||null};
}
export function positionRows(buttons=[]){const rows=new Map();for(const b of buttons){const r=Number(b.row)||0,c=Number(b.column)||0;if(!rows.has(r))rows.set(r,new Map());const columns=rows.get(r);if(!columns.has(c))columns.set(c,[]);columns.get(c).push(b);}return [...rows].sort((a,b)=>a[0]-b[0]).map(([row,cols])=>({row,columns:[...cols].sort((a,b)=>a[0]-b[0]).map(([column,buttons])=>({column,buttons}))}));}
export function outcomeGroups(outcomes=[]){const groups=new Map();for(const o of outcomes){const key=JSON.stringify([o.targetMessageIds||[],o.effects||[],o.result||'unknown',o.certainty||'unknown']);if(!groups.has(key))groups.set(key,{...o,variants:[]});groups.get(key).variants.push(o);}return [...groups.values()];}
export function targetLabel(message){const text=message?.content?.template;if(!text)return 'Сообщение без извлечённого текста';return String(text).split('\n').find(x=>x.trim())?.slice(0,110)||'Сообщение';}

// Only replace expressions explicitly identified by the extractor; literal text stays unchanged.
export function displayTemplate(value){
 const template=typeof value==='string'?value:value?.template;
 if(typeof template!=='string')return '';
 let result=template;
 for(const expression of [...new Set(Array.isArray(value?.params)?value.params:[])].filter(x=>typeof x==='string'&&x.length).sort((a,b)=>b.length-a.length)) result=result.split('{'+expression+'}').join('…');
 return result;
}
