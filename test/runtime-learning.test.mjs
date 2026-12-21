import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { run } from '../src/telegram.mjs';

async function exerciseMockLearning(staging) {
  const dir = mkdtempSync(join(tmpdir(), 'learning-runtime-')), media = join(dir, 'media'); mkdirSync(media);
  for (let i = 1; i <= 6; i++) copyFileSync(new URL('../assets/paid.mp4', import.meta.url), join(media, `lesson-${i}.mp4`));
  const old = { ...process.env }; for (const key of Object.keys(process.env)) if (/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token', TELEGRAM_BOT_USERNAME: 'synthetic_bot', TELEGRAM_COURSE_MODE: 'learning', TELEGRAM_STATE_FILE: join(dir, 'offset.json'), COURSE_MEDIA_DIR: media, LEARNING_SECRET: 'a'.repeat(64) });
  if (staging) {
    const { createHash } = await import('node:crypto'); const { writeFileSync } = await import('node:fs');
    const content = Array.from({ length: 6 }, (_, i) => { const path = `lesson-${i + 1}.mp4`; return { path, sha256: createHash('sha256').update(readFileSync(join(media, path))).digest('hex') }; });
    const contract = { version: 1, environment: 'staging', bot: { id: 123456, username: 'synthetic_bot' }, courseMode: 'learning', paymentMode: 'simulated', stateDir: dir, contentRoot: media, content };
    const file = join(dir, 'contract.json'); writeFileSync(file, JSON.stringify(contract));
    Object.assign(process.env, { TELEGRAM_DEPLOY_CONTRACT: file, LEARNING_PAYMENT_MODE: 'simulated' });
  }
  const controller = new AbortController(), requests = [], fields = [], expected = ['buy', 'payment-options', 'checkout', /^buy-role:.*:parent$/, /^pay-parent:/];
  let poll = 0, update = 0, messageId = 0, buttons = [], answers = 0;
  const waitFor = async (condition) => { const end = Date.now() + 3000; while (!condition()) { if (Date.now() > end) throw new Error("synthetic interaction timed out"); await new Promise(resolve => setTimeout(resolve, 5)); } };
  const request = async (target, options) => {
    const url = new URL(target); assert.equal(url.origin, 'https://api.telegram.org'); assert.match(url.pathname, /^\/bot123456:synthetic_test_token\//);
    const method = url.pathname.split('/').pop(); const body = typeof options.body === 'string' ? JSON.parse(options.body) : {}; requests.push(method); fields.push(body);
    let result = true;
    if (method === 'getMe') result = { id: 123456, username: 'synthetic_bot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'sendMessage') { messageId++; buttons = body.reply_markup?.inline_keyboard?.flat() ?? []; result = { message_id: messageId }; }
    else if (method === 'editMessageText') { buttons = body.reply_markup?.inline_keyboard?.flat() ?? []; result = true; }
    else if (method === 'answerCallbackQuery') { answers++; }
    else if (method === 'getUpdates') {
      poll++;
      if (poll === 1) return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0 } }), { status: 429 });
      if (update === 0) result = [{ update_id: ++update, message: { chat: { id: 11, type: 'private' }, from: { id: 11 }, text: '/start' } }];
      else if (update === 1) result = [{ update_id: ++update, message: { chat: { id: 11, type: 'private' }, from: { id: 11 }, text: 'Тест' } }];
      else if (update - 2 < expected.length) {
        const want = expected[update - 2];
        if (update > 2) await waitFor(() => answers >= update - 2);
        await waitFor(() => buttons.some(b => typeof b.callback_data === 'string' && (typeof want === 'string' ? b.callback_data === want : want.test(b.callback_data))));
        const chosen = buttons.find(b => typeof b.callback_data === 'string' && (typeof want === 'string' ? b.callback_data === want : want.test(b.callback_data)));
        assert.ok(chosen, `missing callback ${want}; available: ${buttons.map(b => b.callback_data)}`);
        result = [{ update_id: ++update, callback_query: { id: `q${update}`, from: { id: 11 }, data: chosen.callback_data, message: { message_id: messageId, chat: { id: 11, type: 'private' }, has_protected_content: true } } }];
      } else { await waitFor(() => answers >= expected.length); controller.abort(); result = []; }
    }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    await run(controller.signal, { request });
    assert.equal(poll, 9); assert.equal(JSON.parse(readFileSync(join(dir, 'offset.json'))).offset, 8);
    const db = new DatabaseSync(join(dir, ...(staging ? ['learning-simulated-staging-v1'] : []), 'telegram-learning-123456.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) n FROM payments').get().n, 1); assert.equal(db.prepare('SELECT count(*) n FROM enrollments').get().n, 1); } finally { db.close(); }
    assert.ok(fields.some(f => typeof f.text === 'string' && /курс|доступ/i.test(f.text)));
    if (staging) assert.ok(fields.some(f => typeof f.text === 'string' && /Тестовая оплата: списания не было/.test(f.text)));
  } finally { for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, old); rmSync(dir, { recursive: true, force: true }); }
}

test('synthetic learning run retries 429 and grants mock access via observed menu callbacks', { timeout: 10000 }, () => exerciseMockLearning(false));
test('explicit staging simulated contract completes mock checkout without PayKeeper calls', { timeout: 10000 }, () => exerciseMockLearning(true));

test('normal entrypoint accepts fiscal profile only for confirmed private sandbox', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fiscal-runtime-')), media = join(dir, 'media'); mkdirSync(media);
  for (let i = 1; i <= 6; i++) copyFileSync(new URL('../assets/paid.mp4', import.meta.url), join(media, `lesson-${i}.mp4`));
  const old = { ...process.env }; for (const key of Object.keys(process.env)) if (/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token', TELEGRAM_BOT_USERNAME: 'synthetic_bot', TELEGRAM_COURSE_MODE: 'learning', TELEGRAM_STATE_FILE: join(dir, 'offset.json'), COURSE_MEDIA_DIR: media, LEARNING_SECRET: 'a'.repeat(64), LEARNING_PAYMENT_MODE: 'sandbox', PAYKEEPER_TERMINAL_MODE: 'sandbox', PAYKEEPER_TERMINAL_URL: 'https://sandbox.example', PAYKEEPER_API_LOGIN: 'fixture', PAYKEEPER_API_PASSWORD: 'fixture', PAYKEEPER_SANDBOX_CONFIRMED: '1', PAYKEEPER_FISCAL_PROFILE: 'service_full_no_vat' });
  const controller = new AbortController(); let polling = false;
  const request = async (target) => { const method = new URL(target).pathname.split('/').pop(); let result = true;
    if (method === 'getMe') result = { id: 123456, username: 'synthetic_bot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'getUpdates') { polling = true; controller.abort(); result = []; }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    await run(controller.signal, { request }); assert.equal(polling, true);
    process.env.LEARNING_PAYMENT_MODE = ''; await assert.rejects(run(new AbortController().signal, { request }), /фискального профиля/);
    process.env.LEARNING_PAYMENT_MODE = 'sandbox'; process.env.PAYKEEPER_FISCAL_PROFILE = 'unsupported'; await assert.rejects(run(new AbortController().signal, { request }), /фискального профиля/);
  } finally { for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, old); rmSync(dir, { recursive: true, force: true }); }
});

test('simulated payment cannot start without the explicit staging contract', async () => {
  const old = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) if (/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key)) delete process.env[key];
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token', TELEGRAM_BOT_USERNAME: 'synthetic_bot', TELEGRAM_COURSE_MODE: 'learning', LEARNING_PAYMENT_MODE: 'simulated' });
    let contacted = false;
    await assert.rejects(run(new AbortController().signal, { request: async () => { contacted = true; throw Error('unexpected network'); } }), /режим оплаты/);
    assert.equal(contacted, false);
  } finally { for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, old); }
});

test('live-test runtime accepts only the configured private account and never contacts the terminal on start', { timeout: 10000 }, async () => {
  const { createHash } = await import('node:crypto');
  const dir = mkdtempSync(join(tmpdir(), 'live-runtime-')), media = join(dir, 'media'); mkdirSync(media);
  for (let i = 1; i <= 6; i++) copyFileSync(new URL('../assets/paid.mp4', import.meta.url), join(media, `lesson-${i}.mp4`));
  const old = { ...process.env }, previousFetch = globalThis.fetch;
  for (const key of Object.keys(process.env)) if (/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key)) delete process.env[key];
  const content = Array.from({ length: 6 }, (_, i) => { const path = `lesson-${i + 1}.mp4`; return { path, sha256: createHash('sha256').update(readFileSync(join(media, path))).digest('hex') }; });
  const contract = { version: 1, environment: 'staging', bot: { id: 123456, username: 'synthetic_bot' }, courseMode: 'learning', paymentMode: 'paykeeper-live-test', stateDir: dir, contentRoot: media, content };
  const file = join(dir, 'contract.json'); writeFileSync(file, JSON.stringify(contract));
  Object.assign(process.env, { TELEGRAM_DEPLOY_CONTRACT: file, TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token', TELEGRAM_BOT_USERNAME: 'synthetic_bot', TELEGRAM_COURSE_MODE: 'learning', TELEGRAM_STATE_FILE: join(dir, 'offset.json'), COURSE_MEDIA_DIR: media, LEARNING_SECRET: 'a'.repeat(64), LEARNING_PAYMENT_MODE: 'paykeeper-live-test', PAYKEEPER_LIVE_TEST_CONFIRMED: '1', PAYKEEPER_LIVE_TEST_TELEGRAM_ID: '11', PAYKEEPER_TERMINAL_MODE: 'live', PAYKEEPER_FISCAL_PROFILE: 'service_full_no_vat', PAYKEEPER_TERMINAL_URL: 'https://merchant.example/', PAYKEEPER_API_LOGIN: 'fixture', PAYKEEPER_API_PASSWORD: 'fixture' });
  const controller = new AbortController(), recipients = []; let poll = 0, terminalCalls = 0;
  globalThis.fetch = async () => { terminalCalls++; throw Error('unexpected merchant request'); };
  const request = async (target, options) => {
    const method = new URL(target).pathname.split('/').pop(), body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
    let result = true;
    if (method === 'getMe') result = { id: 123456, username: 'synthetic_bot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'sendMessage') { recipients.push(body.chat_id); result = { message_id: 1 }; }
    else if (method === 'getUpdates') {
      if (++poll === 1) result = [
        { update_id: 1, message: { chat: { id: 12, type: 'private' }, from: { id: 12 }, text: '/start' } },
        { update_id: 2, message: { chat: { id: 11, type: 'group' }, from: { id: 11 }, text: '/start' } },
        { update_id: 3, message: { chat: { id: 11, type: 'private' }, from: { id: 11 }, text: '/start' } },
      ];
      else { const deadline = Date.now() + 3000; while (!recipients.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5)); controller.abort(); result = []; }
    }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  };
  try { await run(controller.signal, { request }); assert.deepEqual(recipients, [11]); assert.equal(terminalCalls, 0); }
  finally { globalThis.fetch = previousFetch; for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, old); rmSync(dir, { recursive: true, force: true }); }
});

test('live-test guest stays isolated while the second tester reaches the staging admin', { timeout: 10000 }, async () => {
  const { createHash } = await import('node:crypto');
  const dir = mkdtempSync(join(tmpdir(), 'live-runtime-')), media = join(dir, 'media'); mkdirSync(media);
  for (let i = 1; i <= 6; i++) copyFileSync(new URL('../assets/paid.mp4', import.meta.url), join(media, `lesson-${i}.mp4`));
  const old = { ...process.env }, previousFetch = globalThis.fetch;
  for (const key of Object.keys(process.env)) if (/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key)) delete process.env[key];
  const content = Array.from({ length: 6 }, (_, i) => { const path = `lesson-${i + 1}.mp4`; return { path, sha256: createHash('sha256').update(readFileSync(join(media, path))).digest('hex') }; });
  const contract = { version: 1, environment: 'staging', bot: { id: 123456, username: 'MyCourseTestRoomBot' }, courseMode: 'learning', paymentMode: 'paykeeper-live-test', stateDir: dir, contentRoot: media, content };
  const file = join(dir, 'contract.json'); writeFileSync(file, JSON.stringify(contract));
  writeFileSync(join(dir, 'legal-drafts.json'), JSON.stringify({ format: 1, status: 'draft', version: 'fixture',
    documents: { offer: 'Договор', privacy: 'Политика', consent: 'Согласие' } }));
  Object.assign(process.env, { TELEGRAM_DEPLOY_CONTRACT: file, TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token', TELEGRAM_BOT_USERNAME: 'MyCourseTestRoomBot', TELEGRAM_COURSE_MODE: 'learning', TELEGRAM_STATE_FILE: join(dir, 'offset.json'), COURSE_MEDIA_DIR: media, LEARNING_SECRET: 'a'.repeat(64), LEARNING_PAYMENT_MODE: 'paykeeper-live-test', PAYKEEPER_LIVE_TEST_CONFIRMED: '1', PAYKEEPER_LIVE_TEST_TELEGRAM_ID: '11', PAYKEEPER_LIVE_TEST_GUEST_ID: '22', PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID: '54', LEARNING_OWNER_IDS: '54', PAYKEEPER_TERMINAL_MODE: 'live', PAYKEEPER_FISCAL_PROFILE: 'service_full_no_vat', PAYKEEPER_TERMINAL_URL: 'https://merchant.example/', PAYKEEPER_API_LOGIN: 'fixture', PAYKEEPER_API_PASSWORD: 'fixture' });
  const controller = new AbortController(), recipients = []; let poll = 0, terminalCalls = 0, videoOpened = false, ownerPanel = false, confirm, step = 0;
  globalThis.fetch = async () => { terminalCalls++; throw Error('unexpected merchant request'); };
  const request = async (target, options) => {
    const method = new URL(target).pathname.split('/').pop(), body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
    let result = true;
    if (method === 'getMe') result = { id: 123456, username: 'MyCourseTestRoomBot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'sendMessage') {
      recipients.push(body.chat_id);
      if (body.chat_id === 54) confirm = body.reply_markup?.inline_keyboard[0][0].callback_data;
      result = { message_id: 1 };
    }
    else if (method === 'editMessageText' && body.chat_id === 54) {
      step++;
      confirm = body.reply_markup?.inline_keyboard[0][0].callback_data;
      ownerPanel = body.text.includes('Панель владельца');
    }
    else if (method === 'editMessageMedia') { videoOpened = true; result = { message_id: 1, has_protected_content: true }; }
    else if (method === 'getUpdates') {
      if (++poll === 1) result = [
        { update_id: 1, message: { chat: { id: 12, type: 'private' }, from: { id: 12 }, text: '/start' } },
        { update_id: 2, message: { chat: { id: 11, type: 'group' }, from: { id: 11 }, text: '/start' } },
        { update_id: 3, message: { chat: { id: 11, type: 'private' }, from: { id: 11 }, text: '/start' } },
        { update_id: 4, message: { chat: { id: 22, type: 'private' }, from: { id: 22 }, text: '/start' } },
        { update_id: 5, message: { chat: { id: 22, type: 'private' }, from: { id: 22 }, text: '/admin' } },
        { update_id: 6, message: { chat: { id: 54, type: 'private' }, from: { id: 55 }, text: '/admin' } },
        { update_id: 7, message: { chat: { id: 54, type: 'private' }, from: { id: 54 }, text: '/admin' } },
      ];
      else if (poll === 2) { const deadline = Date.now() + 3000; while (recipients.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5)); result = [{ update_id: 8, callback_query: { id: 'guest-callback', from: { id: 22 }, message: { message_id: 1, chat: { id: 22, type: 'private' }, has_protected_content: true }, data: 'demo' } },
        { update_id: 9, callback_query: { id: 'owner-callback', from: { id: 54 }, message: { message_id: 1, chat: { id: 54, type: 'private' } }, data: confirm } }]; }
      else if (poll === 3 || poll === 4) {
        const deadline = Date.now() + 2000;
        while (step < poll - 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        result = [{update_id: 7+poll, callback_query:{id:'owner-'+poll,from:{id:54},message:{message_id:1,chat:{id:54,type:'private'}},data:confirm}}];
      }
      else { const deadline = Date.now() + 3000; while ((!videoOpened || !ownerPanel) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5)); controller.abort(); result = []; }
    }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  };
  try { await run(controller.signal, { request }); assert.deepEqual(recipients.sort(), [11, 22, 54]); assert.equal(terminalCalls, 0); assert.equal(videoOpened, true); assert.equal(ownerPanel, true); }
  finally { globalThis.fetch = previousFetch; for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, old); rmSync(dir, { recursive: true, force: true }); }
});


test('live run selects independent learning state while preserving the original queue and paid profile', { timeout: 10000 }, async () => {
  const { createHash } = await import('node:crypto');
  const { createLearningApplication } = await import('../src/learning/app.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'live-run-')), media = join(dir, 'media'); mkdirSync(media);
  for (let i=1;i<=6;i++) copyFileSync(new URL('../assets/paid.mp4', import.meta.url), join(media, `lesson-${i}.mp4`));
  const old = { ...process.env }, previousFetch = globalThis.fetch;
  for (const key of Object.keys(process.env)) if (/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key)) delete process.env[key];
  const content = Array.from({length:6}, (_,i) => {const path=`lesson-${i+1}.mp4`;return {path,sha256:createHash('sha256').update(readFileSync(join(media,path))).digest('hex')};});
  const contract = {version:1,environment:'staging',bot:{id:123456,username:'synthetic_bot'},courseMode:'learning',paymentMode:'paykeeper-live-test',stateDir:dir,contentRoot:media,content};
  const file=join(dir,'contract.json');writeFileSync(file,JSON.stringify(contract));
  Object.assign(process.env,{TELEGRAM_DEPLOY_CONTRACT:file,TELEGRAM_BOT_TOKEN:'123456:synthetic_test_token',TELEGRAM_BOT_USERNAME:'synthetic_bot',TELEGRAM_COURSE_MODE:'learning',TELEGRAM_STATE_FILE:join(dir,'offset.json'),COURSE_MEDIA_DIR:media,LEARNING_SECRET:'a'.repeat(64),LEARNING_PAYMENT_MODE:'paykeeper-live-test',PAYKEEPER_LIVE_TEST_CONFIRMED:'1',PAYKEEPER_LIVE_TEST_TELEGRAM_ID:'11',PAYKEEPER_TERMINAL_MODE:'live',PAYKEEPER_FISCAL_PROFILE:'service_full_no_vat',PAYKEEPER_TERMINAL_URL:'https://merchant.example/',PAYKEEPER_API_LOGIN:'fixture',PAYKEEPER_API_PASSWORD:'fixture'});
  globalThis.fetch=async()=>{throw Error('unexpected merchant request');};
  const hash=s=>createHash('sha256').update(s).digest('hex');
  const legacy='paykeeper-live-test-v1-'+hash('123456:11:https://merchant.example');
  const named='paykeeper-live-test-run-v1-'+hash(JSON.stringify([legacy,'sbp-2']));
  const dbPath=name=>join(dir,name,'telegram-learning-123456.sqlite');
  const appAt=name=>createLearningApplication(dbPath(name),{secret:'a'.repeat(64),botId:123456,media:new Map(Array.from({length:6},(_,i)=>[`lesson-${i+1}`,{}])),config:{environment:'paykeeper-live-test',standardPrice:10000,amdPrice:10000},payment:{mode:'paykeeper-live-test',terminal:'https://merchant.example/',method:'',client:{},fiscalProfile:'service_full_no_vat',allowedOwner:11}});
  async function pollOnce(updateId) {
    const controller=new AbortController(),sent=[],offsets=[];let polls=0;
    const request=async(target,options)=>{const method=new URL(target).pathname.split('/').pop(),body=typeof options.body==='string'?JSON.parse(options.body):{};let result=true;
      if(method==='getMe')result={id:123456,username:'synthetic_bot'};
      else if(method==='getWebhookInfo')result={url:''};
      else if(method==='sendMessage'){sent.push(body);result={message_id:1};}
      else if(method==='getUpdates'){offsets.push(body.offset);if(++polls===1)result=[{update_id:updateId,message:{chat:{id:11,type:'private'},from:{id:11},text:'/start'}},{update_id:updateId+1,message:{chat:{id:12,type:'private'},from:{id:12},text:'/start'}}];else{const end=Date.now()+3000;while(!sent.length&&Date.now()<end)await new Promise(r=>setTimeout(r,5));controller.abort();result=[];}}
      return new Response(JSON.stringify({ok:true,result}),{headers:{'content-type':'application/json'}});
    };
    await run(controller.signal,{request});assert.deepEqual(sent.map(x=>x.chat_id),[11]);return {sent,offsets};
  }
  try {
    await pollOnce(1);
    let app=appAt(legacy);app.store.observe({id:11});const order=app.store.checkout(11,{buyerRole:'athlete'});app.store.pay(11,order.id);app.blocks.open(11,'lesson-1');app.blocks.watch(11,'lesson-1');const saved=app.blocks.progress(11,'lesson-1').watched_at;app.close();
    const restored=await pollOnce(3);assert.equal(restored.offsets[0],3);
    app=appAt(legacy);assert.equal(app.family.access(11).order_id,order.id);assert.equal(app.blocks.progress(11,'lesson-1').watched_at,saved);app.close();
    process.env.PAYKEEPER_LIVE_TEST_RUN_ID='sbp-2';
    const fresh=await pollOnce(5);assert.equal(fresh.offsets[0],5);assert.match(fresh.sent[0].text,/как|имя|обращаться/i);
    assert.equal(JSON.parse(readFileSync(join(dir,legacy,'telegram-offset.json'))).offset,7);
    app=appAt(named);assert.equal(app.family.access(11),undefined);assert.equal(app.store.one('SELECT count(*) n FROM orders').n,0);app.close();
    app=appAt(legacy);assert.equal(app.family.access(11).order_id,order.id);assert.equal(app.blocks.progress(11,'lesson-1').watched_at,saved);app.close();
    delete process.env.PAYKEEPER_LIVE_TEST_RUN_ID;const again=await pollOnce(7);assert.equal(again.offsets[0],7);
    assert.equal(JSON.parse(readFileSync(join(dir,legacy,'telegram-offset.json'))).offset,9);
  } finally {globalThis.fetch=previousFetch;for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,old);rmSync(dir,{recursive:true,force:true});}
});

test('production live uses isolated state and serves two private users over the approved local API', {timeout:10000}, async()=>{
  const {createHash}=await import('node:crypto');
  const dir=mkdtempSync(join(tmpdir(),'prod-runtime-')),media=join(dir,'media');mkdirSync(media);
  for(let i=1;i<=6;i++)copyFileSync(new URL('../assets/paid.mp4',import.meta.url),join(media,`lesson-${i}.mp4`));
  const old={...process.env},previousFetch=globalThis.fetch;
  for(const key of Object.keys(process.env))if(/^(TELEGRAM_|LEARNING_|PAYKEEPER_|COURSE_)/.test(key))delete process.env[key];
  const content=Array.from({length:6},(_,i)=>{const path=`lesson-${i+1}.mp4`;return {path,sha256:createHash('sha256').update(readFileSync(join(media,path))).digest('hex')};});
  const contract={version:1,environment:'production',bot:{id:123456,username:'synthetic_bot'},courseMode:'learning',paymentMode:'paykeeper-live',telegramApi:'local',stateDir:dir,contentRoot:media,content};
  const file=join(dir,'contract.json');writeFileSync(file,JSON.stringify(contract));
  Object.assign(process.env,{TELEGRAM_DEPLOY_CONTRACT:file,TELEGRAM_LOCAL_API:'1',TELEGRAM_BOT_TOKEN:'123456:synthetic_test_token',TELEGRAM_BOT_USERNAME:'synthetic_bot',TELEGRAM_COURSE_MODE:'learning',TELEGRAM_STATE_FILE:join(dir,'offset.json'),COURSE_MEDIA_DIR:media,LEARNING_SECRET:'a'.repeat(64),LEARNING_PAYMENT_MODE:'paykeeper-live',PAYKEEPER_LIVE_CONFIRMED:'1',PAYKEEPER_TERMINAL_MODE:'live',PAYKEEPER_FISCAL_PROFILE:'service_full_no_vat',PAYKEEPER_TERMINAL_URL:'https://merchant.example/',PAYKEEPER_API_LOGIN:'fixture',PAYKEEPER_API_PASSWORD:'fixture'});
  globalThis.fetch=async()=>{throw Error('unexpected merchant request');};
  const controller=new AbortController(),sent=[];let poll=0;
  const request=async(target,options)=>{const u=new URL(target);assert.equal(u.origin,'http://telegram-bot-api:8081');const method=u.pathname.split('/').pop(),body=typeof options.body==='string'?JSON.parse(options.body):{};let result=true;
    if(method==='getMe')result={id:123456,username:'synthetic_bot'};else if(method==='getWebhookInfo')result={url:''};
    else if(method==='sendMessage'){sent.push(body);result={message_id:sent.length};}
    else if(method==='getUpdates'){if(++poll===1)result=[11,12].map((id,i)=>({update_id:i+1,message:{chat:{id,type:'private'},from:{id},text:'/start'}}));else{const end=Date.now()+3000;while(sent.length<2&&Date.now()<end)await new Promise(r=>setTimeout(r,5));controller.abort();result=[];}}
    return new Response(JSON.stringify({ok:true,result}),{headers:{'content-type':'application/json'}});
  };
  try {
    await run(controller.signal,{request});assert.deepEqual(sent.map(x=>x.chat_id).sort(),[11,12]);for(const message of sent)assert.doesNotMatch(message.text,/тестов|демо/i);
    const namespace='paykeeper-live-v1-'+createHash('sha256').update('123456:https://merchant.example').digest('hex');
    const db=new DatabaseSync(join(dir,namespace,'telegram-learning-123456.sqlite'),{readOnly:true});
    try{assert.equal(db.prepare('SELECT count(*) n FROM accounts').get().n,2);}finally{db.close();}
    assert.equal(JSON.parse(readFileSync(join(dir,namespace,'telegram-offset.json'))).offset,3);
    const {existsSync}=await import('node:fs');assert.equal(existsSync(join(dir,'offset.json')),false);
  }finally{globalThis.fetch=previousFetch;for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,old);rmSync(dir,{recursive:true,force:true});}
});
