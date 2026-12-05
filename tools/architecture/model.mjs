import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import * as contracts from '../../src/architecture/contracts.mjs';
export const architecture = Object.fromEntries(['version','subsystems','events','screens','rules','invariants','machines'].map(k => [k, contracts[k] ?? (k === 'version' ? 1 : [])]));

const root = resolve(import.meta.dirname, '../..');
export const collections = ['subsystems', 'events', 'screens', 'rules', 'invariants', 'machines'];
const clean = value => JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'function' ? undefined : item));
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export const stable = value => JSON.stringify(canonical(value), null, 2) + '\n';
async function sources(dir) {
  let result = [];
  for (const entry of (await readdir(resolve(root, dir), {withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) result.push(...await sources(path));
    else if (entry.isFile() && /\.(mjs|json)$/.test(entry.name)) result.push(path);
  }
  return result;
}
export async function snapshot(model = architecture) {
  const files = [...await sources('src/learning'), ...await sources('src/architecture')].filter(p => !p.includes('/panel'));
  const hashes = {};
  for (const file of files.sort()) hashes[file] = createHash('sha256').update(await readFile(resolve(root, file))).digest('hex');
  return canonical({schemaVersion:1, architecture:clean(model), sourceHashes:hashes});
}
const transitions = machine => Array.isArray(machine.transitions) ? machine.transitions : [];
const stateIds = machine => (Array.isArray(machine.states) ? machine.states : Object.keys(machine.states || {})).map(x=>typeof x === 'string' ? x : x.id);
export function check(model = architecture, traces = []) {
  const errors = [], warnings = [];
  for (const name of collections) {
    if (!Array.isArray(model[name])) { errors.push(`${name}: ожидается массив`); continue; }
    const ids = new Set();
    for (const item of model[name]) {
      if (!item?.id || typeof item.id !== 'string') { errors.push(`${name}: отсутствует строковый id`); continue; }
      if (ids.has(item.id)) errors.push(`Повтор id ${item.id} в ${name}`); else ids.add(item.id);
      if (item.status && !['executable','observed','documented-only'].includes(item.status)) errors.push(`${item.id}: неизвестный статус ${item.status}`);
    }
  }
  for (const subsystem of model.subsystems || []) for (const edge of subsystem.links||[]) {
    for (const id of [edge.from,edge.to]) if (!(model.subsystems||[]).some(x=>x.id===id)) errors.push(`${subsystem.id}: неизвестный узел связи ${id}`);
  }
  for (const screen of model.screens||[]) {
    for (const key of ['action','purpose','params','access','back','fallback','visible','edges','sources','subsystemId']) if (!screen[key]) errors.push(`${screen.id}: отсутствует ${key}`);
    if (screen.subsystemId && !(model.subsystems||[]).some(x=>x.id===screen.subsystemId)) errors.push(`${screen.id}: неизвестная подсистема ${screen.subsystemId}`);
    if (screen.back && screen.back!=='нет' && !(model.screens||[]).some(x=>x.action===screen.back)) errors.push(`${screen.id}: неизвестное действие возврата ${screen.back}`);
    if (screen.sources && (!Array.isArray(screen.sources) || !screen.sources.length)) errors.push(`${screen.id}: отсутствует источник обработчика`);
  }
  const graphNodes = (model.subsystems||[]).map(s=>s.id);
  const graphEdges = (model.subsystems||[]).flatMap(s=>s.links||[]);
  if (graphNodes.length && graphEdges.length) {
    const connected=new Set([graphNodes[0]]); let changed=true;
    while(changed) { changed=false; for(const edge of graphEdges) { if(connected.has(edge.from) && graphNodes.includes(edge.to) && !connected.has(edge.to)) {connected.add(edge.to);changed=true;} if(connected.has(edge.to) && graphNodes.includes(edge.from) && !connected.has(edge.from)) {connected.add(edge.from);changed=true;} } }
    for(const id of graphNodes) if(!connected.has(id)) warnings.push(`${id}: подсистема не связана с остальным объявленным графом`);
  }
  for (const machine of model.machines || []) {
    const states = stateIds(machine), ts = transitions(machine), initial = machine.initial || machine.initialState;
    if (machine.subsystemId && !(model.subsystems||[]).some(x=>x.id===machine.subsystemId)) errors.push(`${machine.id}: неизвестная подсистема ${machine.subsystemId}`);
    if (new Set(ts.map(t=>t.id)).size !== ts.length) errors.push(`${machine.id}: повтор id перехода`);
    if (new Set(states).size !== states.length) errors.push(`${machine.id}: повтор состояния`);
    if (initial && !states.includes(initial)) errors.push(`${machine.id}: неизвестное начальное состояние ${initial}`);
    for (const t of ts) {
      const from = t.from || t.source, to = t.to || t.target;
      if (t.eventId && !(model.events||[]).some(x=>x.id===t.eventId)) errors.push(`${machine.id}: неизвестное событие ${t.eventId}`);
      for (const id of t.ruleIds||[]) if (!(model.rules||[]).some(x=>x.id===id)) errors.push(`${machine.id}: неизвестное правило ${id}`);
      if (from && !states.includes(from)) errors.push(`${machine.id}: неизвестный источник ${from}`);
      if (to && !states.includes(to)) errors.push(`${machine.id}: неизвестная цель ${to}`);
    }
    if (initial && states.length) {
      const reachable = new Set([initial]); let changed = true;
      while (changed) { changed = false; for (const t of ts) { const from=t.from||t.source,to=t.to||t.target; if (reachable.has(from) && to && !reachable.has(to)) {reachable.add(to);changed=true;} } }
      for (const state of states) if (!reachable.has(state)) warnings.push(`${machine.id}: состояние ${state} недостижимо в объявленном графе`);
      for (const state of states) if (!ts.some(t=>(t.from||t.source)===state) && !(machine.states||[]).some(s=>s.id===state && (s.terminal || s.waitingFor))) warnings.push(`${machine.id}: нет объявленных исходящих переходов из ${state}`);
    }
  }
  const observedEvents = new Set(traces.flatMap(t => Array.isArray(t.events) ? t.events.map(e => e.id) : []));
  const seenTransitions = traces.flatMap(t => Array.isArray(t.transitions) ? t.transitions : []);
  const declaredTransitions = (model.machines||[]).flatMap(m => transitions(m).map(t=>({machineId:m.id, transitionId:t.id})));
  const keys = new Set(seenTransitions.map(t=>`${t.machineId}\0${t.transitionId}`));
  const observedTransitions = declaredTransitions.filter(t=>keys.has(`${t.machineId}\0${t.transitionId}`));
  const observedRules = new Set(seenTransitions.flatMap(t=>Array.isArray(t.ruleIds)?t.ruleIds:[]));
  const counts = {events:(model.events||[]).filter(e=>observedEvents.has(e.id)).length,
    machines:(model.machines||[]).filter(m=>observedTransitions.some(t=>t.machineId===m.id)).length,
    rules:(model.rules||[]).filter(r=>observedRules.has(r.id)).length};
  const coverage = Object.fromEntries(collections.map(name => { const declared=(model[name]||[]).length; const exercised=counts[name]||0; return [name,{declared,exercised,uncovered:declared-exercised}]; }));
  coverage.transitions={declared:declaredTransitions.length,exercised:observedTransitions.length,uncovered:declaredTransitions.length-observedTransitions.length};
  return {ok:errors.length===0, errors, warnings, coverage, observed:{events:[...observedEvents].sort(),transitions:observedTransitions,rules:[...observedRules].sort()}, scope:'Статический обход учитывает только объявленные рёбра, не проверяет истинность условий и не доказывает достижимость в приложении. Покрытие показывает только данные текущей сессии: события по trace.events, переходы и их проверенные правила по trace.transitions. Это не покрытие тестового набора.'};
}
export function context(query, model = architecture) {
  const records = collections.flatMap(type=>(model[type]||[]).map(item=>({type,...clean(item)})));
  const selected = records.filter(item=>item.id===query || JSON.stringify(item).includes(query));
  return {query, records:selected};
}
export function diff(before, after) {
  const changes=[];
  for (const type of collections) {
    const old = new Map((before.architecture?.[type]||[]).map(x=>[x.id,x]));
    const next = new Map((after.architecture?.[type]||[]).map(x=>[x.id,x]));
    for (const id of [...new Set([...old.keys(),...next.keys()])].sort()) {
      if (!old.has(id)) changes.push({type,id,change:'added'});
      else if (!next.has(id)) changes.push({type,id,change:'removed'});
      else if (stable(old.get(id))!==stable(next.get(id))) changes.push({type,id,change:'changed'});
    }
  }
  const files=[...new Set([...Object.keys(before.sourceHashes||{}),...Object.keys(after.sourceHashes||{})])].sort().filter(p=>before.sourceHashes?.[p]!==after.sourceHashes?.[p]);
  return {changes, changedSources:files, impact:changes.map(x=>({id:x.id, related:context(x.id, after.architecture).records.map(r=>r.id).filter(id=>id!==x.id)}))};
}
const escape = s=>String(s).replace(/["\n\r]/g,' ');
export function mermaid(model=architecture) {
  let lines=['flowchart LR'];
  for (const [i,s] of (model.subsystems||[]).entries()) lines.push(`  n${i}["${escape(s.name||s.title||s.id)}"]`);
  const nodes=new Map((model.subsystems||[]).map((s,i)=>[s.id,`n${i}`]));
  for (const s of model.subsystems||[]) for (const dep of s.dependsOn||s.dependencies||[]) if(nodes.has(typeof dep==='string'?dep:dep.id)) lines.push(`  ${nodes.get(s.id)} --> ${nodes.get(typeof dep==='string'?dep:dep.id)}`);
  for (const s of model.subsystems||[]) for (const edge of s.links||[]) if(nodes.has(edge.from)&&nodes.has(edge.to)) lines.push(`  ${nodes.get(edge.from)} -->|${escape(edge.relation||'')}| ${nodes.get(edge.to)}`);
  return lines.join('\n')+'\n';
}
