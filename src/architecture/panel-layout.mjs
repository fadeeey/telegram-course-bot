export const overviewFitPadding = '4%';

// Stable ELK inputs contain only topology and rounded geometry, never selection or viewport.
const round=n=>Math.round(Number(n)||0);
export function normalizeMeasure(value){return {width:round(value.width),height:round(value.height),ports:Object.fromEntries(Object.entries(value.ports||{}).sort(([a],[b])=>a.localeCompare(b)).map(([id,p])=>[id,{x:round(p.x),y:round(p.y)}]))};}
export function layoutInput(flow,measures,expanded){
 const children=[...flow.messages.map(m=>{const size=normalizeMeasure(measures[m.id]||{width:320,height:180+(m.keyboard||[]).length*38});return {id:m.id,width:size.width,height:size.height,ports:[{id:`${m.id}:in`,x:0,y:round(size.height/2),width:1,height:1,layoutOptions:{'elk.port.side':'WEST'}},...(m.keyboard||[]).map((b,i)=>({id:`${m.id}:${b.id}`,x:size.ports[b.id]?.x??size.width,y:size.ports[b.id]?.y??150+i*38,width:1,height:1,layoutOptions:{'elk.port.side':'EAST'}})).sort((a,b)=>a.id.localeCompare(b.id))],layoutOptions:{'elk.portConstraints':'FIXED_POS'}};}),...flow.branches.map(b=>{const size=normalizeMeasure(measures[b.id]||{width:250,height:140});return {id:b.id,width:size.width,height:size.height,ports:[{id:`${b.id}:in`,x:0,y:round(size.height/2),width:1,height:1,layoutOptions:{'elk.port.side':'WEST'}},{id:`${b.id}:out`,x:size.width,y:round(size.height/2),width:1,height:1,layoutOptions:{'elk.port.side':'EAST'}}],layoutOptions:{'elk.portConstraints':'FIXED_POS'}};})].sort((a,b)=>a.id.localeCompare(b.id));
 const edges=flow.edges.map(e=>({id:e.id,sources:[`${e.source}:${e.sourceHandle}`],targets:[`${e.target}:${e.targetHandle}`]})).sort((a,b)=>a.id.localeCompare(b.id));
 return {anchor:[...expanded].sort()[0]||null,graph:{id:'root',layoutOptions:{'elk.algorithm':'layered','elk.direction':'RIGHT','elk.spacing.nodeNode':'55','elk.layered.spacing.nodeNodeBetweenLayers':'120','elk.edgeRouting':'ORTHOGONAL'},children,edges}};
}
// Last requested graph wins, including when older asynchronous runs finish later.
export function createLayoutCoordinator(run,apply,fail=()=>{}){
 let version=0,pending=null,lastKey=null,lastValue=null;
 return {request(input){const key=JSON.stringify(input);if(pending?.key===key)return pending.promise;if(key===lastKey){if(pending){version++;pending=null;}apply(lastValue);return Promise.resolve(lastValue);}const current=++version;const promise=Promise.resolve().then(()=>run(input.graph,input)).then(value=>{if(current!==version)return null;pending=null;lastKey=key;lastValue=value;apply(value);return value;},error=>{if(current===version){pending=null;fail(error);}return null;});pending={key,promise};return promise;},dispose(){version++;pending=null;}};
}
export function selectionStyle(edge,selection,unknown=false){const selected=!!selection&&(selection.id===edge.source||selection.id===edge.target||selection.id===edge.sourceHandle);return {stroke:selected?'#91bfa9':'#8a9aa7',strokeWidth:selected?2.2:1.5,opacity:selection&&!selected?.45:1,...(unknown?{strokeDasharray:'5 4'}:{})};}

// Fixed card geometry keeps the overview deterministic without layout changes on zoom.
export function overviewMeasure(message){
 const grouped=new Map();for(const b of message.keyboard||[]){const row=Number(b.row)||0,col=Number(b.column)||0;if(!grouped.has(row))grouped.set(row,new Map());const cells=grouped.get(row);if(!cells.has(col))cells.set(col,[]);cells.get(col).push(b);}
 const rows=[...grouped].sort((a,b)=>a[0]-b[0]);let y=66;const ports={};
 for(const [,cells] of rows){const columns=[...cells].sort((a,b)=>a[0]-b[0]),width=(220-4*(columns.length-1))/columns.length,max=Math.max(...columns.map(([,buttons])=>buttons.length));columns.forEach(([,buttons],index)=>buttons.forEach((button,i)=>{ports[button.id]={x:Math.round(10+(index+1)*width+index*4),y:y+13+i*30};}));y+=max*26+(max-1)*4+4;}
 return {width:240,height:rows.length?y+6:68,ports};
}
export function fullLayoutInput(flow){const measures=Object.fromEntries(flow.messages.map(m=>[m.id,overviewMeasure(m)]));const input=layoutInput(flow,measures,[]);input.anchor=null;return input;}
