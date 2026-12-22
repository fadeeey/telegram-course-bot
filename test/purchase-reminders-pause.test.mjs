import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLearningApplication } from '../src/learning/app.mjs';
import { day } from '../src/learning/time.mjs';

test('purchase reminder pause retires both days across restart, including unplanned subscribers and uncertain delivery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'purchase-pause-'));
  let now=Date.UTC(2026,11,1,12);
  const open=()=>createLearningApplication(join(dir,'db'),{secret:'fixture',now:()=>now,enabled:true,adminIds:new Set([90])});
  let app=open();
  t.after(()=>{app.close(); rmSync(dir,{recursive:true,force:true});});
  for (const id of [1,2,3]) {
    app.store.observe({id});
    app.store.run("UPDATE accounts SET audience='adult',marketing=1 WHERE id=?",id);
    app.store.event('marketing_optin',id);
  }
  const insert=(key,status,offset)=>app.store.run(`INSERT INTO outbox(key,recipient,kind,priority,due_at,data,status,leased_until)
    VALUES(?,1,'marketing',4,?,?,?,?)`,key,now+offset*day,JSON.stringify({dayOffset:offset,index:offset===2?0:1}),status,status==='leased'?now+day:null);
  insert('marketing:1:0','pending',2);
  insert('marketing:1:1','pending',7);
  insert('in-flight','leased',2);
  insert('ambiguous','uncertain',2);
  insert('history','sent',2);
  for(const kind of ['reply','payment','family-review','training','training-setup','block-open','parent-report']) {
    app.outbox.enqueue({kind,key:kind,recipient:2,dueAt:now+30*day});
  }
  app.close(); app=open();
  const status=key=>app.store.one('SELECT status FROM outbox WHERE key=?',key).status;
  for(const key of ['marketing:1:0','marketing:1:1']) assert.equal(status(key),'cancelled');
  for(const key of ['in-flight','ambiguous']) {
    assert.equal(status(key),'uncertain');
    assert.throws(()=>app.outbox.reconcile(90,key,'retry'),/недоступны/);
  }
  app.outbox.reconcile(90,'ambiguous','cancelled');
  assert.equal(status('ambiguous'),'cancelled');
  assert.equal(status('history'),'sent');
  assert.equal(app.outbox.enqueue({kind:'marketing',recipient:3,key:'stale'}).changes,0);
  insert('late','pending',2);
  const sends=[];
  for(const delta of [2,5,4]) {
    now+=delta*day;
    app.reminders.plan();
    assert.equal(app.prepareNotice({kind:'marketing',recipient:3,data:{index:0,dayOffset:2}}),undefined);
    await app.outbox.tick(async (...args)=>sends.push(args),()=>({text:'must not send'}));
    assert.equal(status('late'),'cancelled');
    app.close(); app=open();
  }
  assert.deepEqual(sends,[]);
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind='marketing' AND recipient IN (2,3)").n,0);
  assert.equal(app.store.one("SELECT count(*) n FROM outbox WHERE kind<>'marketing' AND status='pending'").n,7);
  assert.equal(app.store.account(3).marketing,1);
});
