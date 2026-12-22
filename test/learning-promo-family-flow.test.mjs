import test from 'node:test';
import assert from 'node:assert/strict';
import { createLearningApplication } from '../src/learning/app.mjs';
import { releaseMedia } from '../src/release-media.mjs';
const buttons = p => p.reply_markup.inline_keyboard.flat();
const action = (p,prefix) => buttons(p).find(b=>b.callback_data?.startsWith(prefix))?.callback_data;
function setup(t) {
  const app=createLearningApplication(':memory:',{secret:'flow-test',username:'FixtureBot',media:releaseMedia(undefined,true),enabled:true,
    payment:{mode:'paykeeper-live',method:'',terminal:'https://merchant.example',client:{},fiscalProfile:'service_full_no_vat'}});
  t.after(()=>app.close()); return app;
}
test('discount checkout displays exact sum and free activation never requests payment contact',t=>{
  const app=setup(t),s=app.store;
  s.createPromo({code:'NINETY',campaign:'x',percent:99});
  app.handle(1,'start');app.handle(1,'promo');
  let page=app.handle(1,'input','NINETY');assert.match(page.text,/39,99/);assert.doesNotMatch(page.text,/AMD Sports/);
  page=app.handle(1,action(page,'buy-role:').replace(':parent',':athlete'));
  assert.ok(action(page,'provider-athlete:'));
  s.createPromo({code:'FREE',campaign:'x',percent:100});
  app.handle(2,'start');app.handle(2,'promo');page=app.handle(2,'input','FREE');
  page=app.handle(2,action(page,'buy-role:'));const order=s.pendingOrder(2);
  assert.match(page.text,/0 ₽/);assert.ok(action(page,'activate-parent:'));assert.equal(action(page,'provider-parent:'),undefined);
  const stale=app.handle(2,'provider-parent:'+order.id);assert.doesNotMatch(stale.text,/email|телефон/i);
  const done=app.handle(2,'activate-parent:'+order.id);assert.match(done.text,/библиотека всех шести блоков/);assert.doesNotMatch(done.text,/уведомления включены/i);
  assert.ok(action(done,'family-choose:shared'));assert.ok(action(done,'family-choose:invite'));
  assert.equal(app.family.access(2).role,'parent');
  assert.equal(s.one('SELECT count(*) n FROM learning_provider_invoices WHERE order_id=?',order.id).n,0);
  assert.equal(s.one('SELECT count(*) n FROM payments WHERE order_id=?',order.id).n,0);
  assert.match(app.handle(2,'activate-parent:'+order.id).text,/Выберите/);
});
test('parent chooses shared progress then invitation makes all blocks read only and inherits progress',t=>{
  const app=setup(t),s=app.store;
  s.createPromo({code:'FREE',campaign:'x',percent:100});app.handle(1,'start');app.handle(1,'promo');
  let page=app.handle(1,'input','FREE');page=app.handle(1,action(page,'buy-role:'));
  const order=s.pendingOrder(1);app.handle(1,'activate-parent:'+order.id);
  assert.match(app.handle(1,'course').text,/Выберите/);
  app.handle(1,'family-choose:shared');assert.equal(app.family.access(1).role,'shared');
  app.handle(1,'video:lesson-1');app.handle(1,'rules-accept');app.handle(1,'watch:lesson-1');app.handle(1,'hw:lesson-1:done');app.handle(1,'finish:lesson-1');
  const parent=app.family.access(1);const before=s.one('SELECT completed_at FROM block_progress WHERE enrollment_id=? AND block_id=?',parent.id,'lesson-1').completed_at;assert.ok(before);
  page=app.handle(1,'family-choose:invite');assert.match(page.text,/сохранённого места/);assert.equal(app.family.access(1).role,'parent');
  assert.equal(app.handle(1,'video:lesson-6').clip,'lesson-6');
  assert.equal(app.handle(1,'watch:lesson-6').clip,undefined);
  const token=/child_([A-Za-z0-9_-]{32})/.exec(page.text)[1];const child=app.handle(2,'child-start',token);const code=/\b\d{6}\b/.exec(child.text)[0];
  const inv=s.one("SELECT id FROM family_invites WHERE enrollment_id=? AND status='open'",parent.id);
  app.handle(1,'family-code:'+inv.id);page=app.handle(1,'input',code);app.handle(1,action(page,'family-confirm:'));
  assert.equal(app.family.access(2).id,parent.id);
  assert.equal(s.one('SELECT completed_at FROM block_progress WHERE enrollment_id=? AND block_id=?',parent.id,'lesson-1').completed_at,before);
  assert.match(app.handle(2,'course').text,/уведомления включены/i);
});
