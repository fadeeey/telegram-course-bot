import {outcomeGroups,startRoute} from './panel-view.mjs';

// One expansion = one message with its own buttons, all represented alternatives and targets.
export function buildFlow(snapshot,expandedIds){
  const messages=new Map((snapshot.messages||[]).map(m=>[m.id,m]));const outcomes=snapshot.outcomes||[];const visible=new Set(),branches=[],edges=[];
  for(const id of [...new Set(expandedIds)].sort()){const message=messages.get(id);if(!message)continue;visible.add(id);for(const button of message.keyboard||[]){
    const groups=outcomeGroups(outcomes.filter(o=>o.actionId===button.actionId)).sort((a,b)=>JSON.stringify([a.targetMessageIds,a.effects,a.result,a.certainty]).localeCompare(JSON.stringify([b.targetMessageIds,b.effects,b.result,b.certainty])));
    if(!groups.length)groups.push(button.kind==='url'||button.kind==='copy'?{id:`external:${button.id}`,result:button.kind,certainty:'direct',targetMessageIds:[],effects:[button.payloadTemplate||'Значение не определено'],variants:[]}:{id:`missing:${button.id}`,result:'unknown',certainty:'unknown',targetMessageIds:[],effects:[],variants:[]});
    for(const [index,outcome] of groups.entries()){
      const branchId=`branch:${button.id}:${index}`;branches.push({id:branchId,buttonId:button.id,messageId:id,outcome});
      edges.push({id:`edge:${id}:${branchId}`,source:id,sourceHandle:button.id,target:branchId,targetHandle:'in'});
      for(const target of outcome.targetMessageIds||[])if(messages.has(target)){visible.add(target);edges.push({id:`edge:${branchId}:${target}`,source:branchId,sourceHandle:'out',target,targetHandle:'in'});}
    }
  }}
  return {messages:[...visible].sort().map(id=>messages.get(id)),branches:branches.sort((a,b)=>a.id.localeCompare(b.id)),edges:edges.sort((a,b)=>a.id.localeCompare(b.id))};
}
export function initialMessage(snapshot,mode='learning') {return startRoute(snapshot,mode==='all'?'learning':mode).preferred?.targetMessageIds?.[0] || null;}

// Preserve every real message, merging only identical button-to-target pairs.
export function buildFullFlow(snapshot){
 const messages=[...(snapshot.messages||[])].sort((a,b)=>a.id.localeCompare(b.id)),ids=new Set(messages.map(m=>m.id)),byAction=new Map(),edges=new Map();
 for(const o of snapshot.outcomes||[]){if(!byAction.has(o.actionId))byAction.set(o.actionId,[]);byAction.get(o.actionId).push(o);}
 for(const m of messages)for(const b of m.keyboard||[])for(const o of byAction.get(b.actionId)||[])for(const target of o.targetMessageIds||[]){if(!ids.has(target))continue;const id=JSON.stringify([m.id,b.id,target]);if(!edges.has(id))edges.set(id,{id,source:m.id,sourceHandle:b.id,target,targetHandle:'in',outcomes:[]});const edge=edges.get(id);if(!edge.outcomes.some(x=>x.id===o.id))edge.outcomes.push(o);}
 return {messages,branches:[],edges:[...edges.values()].sort((a,b)=>a.id.localeCompare(b.id)).map(e=>({...e,outcomes:e.outcomes.sort((a,b)=>a.id.localeCompare(b.id))}))};
}
