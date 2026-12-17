/* Read-only adaptation of Umbot Flow; MIT © 2026 Maxim-M.
 * Source commit 77e1efb12d8ce38f874df3065cb79011c6fe2042; see UMBOT-FLOW-LICENSE.txt. */
import React,{useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ReactFlow,Background,Controls,ReactFlowProvider,BaseEdge,getBezierPath,useNodesInitialized,useReactFlow} from '@xyflow/react';
import ELK from 'elkjs/lib/elk.bundled.js';
import '@xyflow/react/dist/style.css';
import './panel.css';
import {FullMessageNode} from './panel-full-node.jsx';
import {FullDetail} from './panel-full-detail.jsx';
import {buildFullFlow} from './panel-flow-model.mjs';
import {fullLayoutInput,overviewFitPadding,overviewMeasure,createLayoutCoordinator,selectionStyle} from './panel-layout.mjs';
const elk=new ELK(),nodeTypes={message:FullMessageNode};
const arr=x=>Array.isArray(x)?x:[];
function FlowEdge(props){const [fallback]=getBezierPath(props),points=props.data?.points||[],path=points.length?`M ${props.sourceX} ${props.sourceY} `+points.map(p=>`L ${p.x} ${p.y}`).join(' ')+` L ${props.targetX} ${props.targetY}`:fallback;return <BaseEdge id={props.id} path={path} style={props.style}/>;}
const edgeTypes={flow:FlowEdge};
function App(){const [snapshot,setSnapshot]=useState(null),[layout,setLayout]=useState(null),[selection,setSelection]=useState(null),[error,setError]=useState(''),[near,setNear]=useState(false);const applied=useRef(''),last=useRef(null),fitted=useRef(false);const {fitView}=useReactFlow(),ready=useNodesInitialized();
 useEffect(()=>{let stopped=false;async function poll(){try{const response=await fetch('/api/revision');if(!response.ok)throw Error('Не удалось проверить обновление');const {revision}=await response.json();if(revision!==applied.current){const r=await fetch('/api/navigation'),result=await r.json();if(!r.ok)throw Error(result.error||'Не удалось загрузить схему');if(stopped)return;last.current=result.snapshot;setSnapshot(result.snapshot);applied.current=result.revision;}if(!stopped)setError('');}catch(e){if(!stopped)setError((last.current?'Схема может быть устаревшей: ':'Ошибка загрузки: ')+e.message);}}poll();const timer=setInterval(poll,2500);return()=>{stopped=true;clearInterval(timer)};},[]);
 const flow=useMemo(()=>buildFullFlow(snapshot||{}),[snapshot]);const input=useMemo(()=>fullLayoutInput(flow),[flow]),layoutKey=JSON.stringify(input);
 const coordinator=useMemo(()=>createLayoutCoordinator(async graph=>elk.layout(graph),value=>{setLayout(value);setError('');},err=>setError('Не удалось построить схему: '+err.message)),[]);useEffect(()=>()=>coordinator.dispose(),[coordinator]);useLayoutEffect(()=>{if(snapshot)coordinator.request(input);},[layoutKey,coordinator]);
 const {nodes,edges}=useMemo(()=>{if(!layout)return {nodes:[],edges:[]};const positions=new Map(arr(layout.children).map(p=>[p.id,{x:p.x,y:p.y}]));const nodes=flow.messages.filter(m=>positions.has(m.id)).map(m=>{const size=overviewMeasure(m);return {id:m.id,type:'message',position:positions.get(m.id),style:{width:size.width,height:size.height},data:{message:m,select:setSelection,selected:selection?.type==='message'&&selection.id===m.id,button:selection?.type==='button'&&selection.messageId===m.id?selection.id:null},draggable:false};});const edges=flow.edges.filter(e=>positions.has(e.source)&&positions.has(e.target)).map(e=>{const route=arr(layout.edges).find(x=>x.id===e.id),points=arr(route?.sections).flatMap(s=>[s.startPoint,...arr(s.bendPoints),s.endPoint].filter(Boolean));const selected=selection?.type==='edge'&&selection.id===e.id||selection?.type==='button'&&selection.id===e.sourceHandle;return {...e,type:'flow',data:{points},style:selected?{stroke:'#b2dfca',strokeWidth:2.5,opacity:1}:selectionStyle(e,null)};});return {nodes,edges};},[layout,flow,selection]);
 useEffect(()=>{if(ready&&nodes.length&&!fitted.current){fitted.current=true;fitView({padding:overviewFitPadding,minZoom:0.001,maxZoom:1,duration:0});}},[ready,nodes.length,fitView]);
 const selectButton=useCallback((messageId,id)=>setSelection({type:'button',messageId,id}),[]);
 return <main className={'full-canvas '+(near?'near':'overview')}><ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} nodesDraggable={false} nodesConnectable={false} onPaneClick={()=>setSelection(null)} onEdgeClick={(_,edge)=>setSelection({type:'edge',id:edge.id})} onMoveEnd={(_,viewport)=>setNear(viewport.zoom>=0.24)} minZoom={0.001} maxZoom={2}><Background color="#252e38" gap={28}/><Controls showInteractive={false}/></ReactFlow>{error&&<div className="sr-only" role="alert">{error}</div>}<FullDetail snapshot={snapshot||{}} flow={flow} selection={selection} onClose={()=>setSelection(null)} onButton={selectButton}/></main>}
createRoot(document.getElementById('root')).render(<ReactFlowProvider><App/></ReactFlowProvider>);
