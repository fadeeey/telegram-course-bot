import {buttonLabel} from "../src/learning/ui.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {createLearningApplication} from '../src/learning/app.mjs';
import {buildVerifiedMenus,validate} from '../tools/verified-menus/generate.mjs';

let snapshot;
test.before(async()=>{snapshot=await buildVerifiedMenus({maxDepth:1,maxMenusPerFixture:20});});
const root=id=>snapshot.menus.find(m=>m.id===`menu:${id}:root`);
function follow(menu,label){const button=menu.keyboard.flat().find(b=>b.text===buttonLabel(label));assert.ok(button,`missing ${label}`);const edge=snapshot.edges.find(e=>e.buttonId===button.id);assert.equal(edge.result,'message');return snapshot.menus.find(m=>m.id===edge.toMenuId);}
test('captured start, rules, purchase and family screens come from handler results',()=>{
  const start=root('learning-visitor');assert.equal(snapshot.startMenuId,start.id);assert.equal(start.entry,'/start');
  assert.match(start.text,/Привет! Я Нина/);
  assert.equal(start.keyboard.flat().length,0);
  for (const id of ['learning-family-athlete','learning-family-parent']) {
    const home=root(id); assert.match(home.text,/^Главная/);
    assert.doesNotMatch(home.text,/Роль вашего аккаунта/);
    assert.ok(home.keyboard.flat().some(b=>b.payload==='blocks'));
  }
  assert.ok(snapshot.coverage.unobserved.length>0);assert.ok(snapshot.edges.some(e=>e.result==='unsupported'));
});
test('checkout sibling buttons use independent state with exact captured callbacks',()=>{
  const checkout=root('learning-checkout');
  const parent=follow(checkout,'Я родитель, покупаю ребёнку');const athlete=follow(checkout,'Я спортсмен, покупаю себе');
  assert.match(parent.text,/Роль вашего аккаунта: Родитель/);assert.match(athlete.text,/Роль вашего аккаунта: Спортсмен/);
  for(const menu of [parent,athlete]) assert.ok(menu.keyboard.flat().some(b=>b.payload?.startsWith('pay-')));
});
test('snapshot restoration preserves DB and injected clock between sibling actions',async()=>{
  let now=1000;const app=createLearningApplication(':memory:',{secret:'offline-test-only',now:()=>now});try{
    await app.handle(1,'start');await app.handle(1,'checkout');const baseline=app.store.db.serialize(),order=app.store.pendingOrder(1);
    await app.handle(1,`buy-role:${order.id}:parent`);assert.equal(app.store.pendingOrder(1).buyer_role,'parent');
    now=2000;app.store.db.deserialize(baseline);now=1000;
    assert.equal(app.store.pendingOrder(1).buyer_role,null);await app.handle(1,`buy-role:${order.id}:athlete`);
    assert.equal(app.store.pendingOrder(1).buyer_role,'athlete');assert.equal(now,1000);
  }finally{app.close();}
});
test('invalid edges and invented targets are rejected',()=>{
  assert.deepEqual(validate(snapshot),[]);
  const broken=structuredClone(snapshot);broken.edges[0].buttonId='invented';assert.ok(validate(broken).some(e=>e.startsWith('invalid_edge')));
  const bad=structuredClone(snapshot);bad.edges.find(e=>e.result==='message').toMenuId='missing';assert.ok(validate(bad).some(e=>e.startsWith('missing_target')));
});
