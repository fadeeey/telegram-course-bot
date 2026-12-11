import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUpdateQueue } from '../src/telegram-update-queue.mjs';

const update = (id, chat = id) => ({ update_id: id, message: { chat: { id: chat, type: 'private' }, text: '/start' } });
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); } throw new Error('timed out'); }
function fixture(options = {}) { const dir = mkdtempSync(join(tmpdir(), 'inbox-')); const file = join(dir, 'updates.sqlite'); return { dir, file, open: (id = 123, seed = 0) => openUpdateQueue(file, id, seed, options) }; }

test('batch insert and accepted offset commit atomically, duplicates and restart preserve high-water mark', async () => {
  const f = fixture({ capacity: 2 }); let q = f.open(123, 5);
  try {
    assert.throws(() => q.accept([update(5), { update_id: 'bad' }]));
    assert.equal(q.offset(), 5); assert.equal(q.count(), 0);
    q.accept([update(5), update(5), update(6)]); assert.equal(q.offset(), 7); assert.equal(q.count(), 2);
    assert.throws(() => q.accept([update(7)]), /capacity/); assert.equal(q.offset(), 7); assert.equal(q.count(), 2);
    q.close(); assert.throws(() => f.open(999), /another bot/); q = f.open(123, 99);
    assert.equal(q.offset(), 7); assert.equal(q.count(), 2); assert.equal(statSync(f.file).mode & 0o077, 0);
    const received = []; q.start(async x => { received.push(x.update_id); }); await until(() => q.count() === 0);
    assert.deepEqual(received.sort(), [5, 6]); assert.equal(q.offset(), 7);
  } finally { await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('four chat lanes are bounded and full queue waits until space is freed', async () => {
  const f = fixture({ capacity: 5, concurrency: 4 }); const q = f.open();
  let release; const gate = new Promise(resolve => { release = resolve; }); const started = [];
  try {
    q.start(async u => { started.push(u.update_id); await gate; }); q.accept([1, 2, 3, 4, 5].map(i => update(i)));
    await until(() => started.length === 4); assert.equal(q.count(), 5);
    const controller = new AbortController(); let woke = false; const waiting = q.waitForSpace(controller.signal).then(() => { woke = true; });
    await tick(); assert.equal(woke, false); release(); await waiting; assert.equal(woke, true);
    await until(() => q.count() === 0); assert.equal(started.length, 5);
  } finally { release(); await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('transient failure retains same-chat ordering and retries without blocking another chat', async () => {
  const f = fixture({ retryMs: 20 }); const q = f.open(); const events = []; let fail = true;
  try {
    q.start(async u => { events.push(u.update_id); if (u.update_id === 1 && fail) { fail = false; throw Error('transient'); } });
    q.accept([update(1, 11), update(2, 11), update(3, 22)]);
    await until(() => q.count() === 0); assert.deepEqual(events, [1, 3, 1, 2]);
  } finally { await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('stop drains active work and leaves queued work for restart', async () => {
  const f = fixture(); let q = f.open(); let release; const gate = new Promise(resolve => { release = resolve; });
  try {
    q.start(async () => gate); q.accept([update(1, 11), update(2, 11)]); await tick();
    const stopping = q.stop(); release(); await stopping; assert.equal(q.count(), 1); q.close();
    q = f.open(); const processed = []; q.start(async u => processed.push(u.update_id)); await until(() => q.count() === 0); assert.deepEqual(processed, [2]);
  } finally { release(); await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('processed contact payload is deleted and absent from the closed inbox database', async () => {
  const f = fixture(); const q = f.open();
  try {
    q.start(async () => {}); const u = update(1); u.message.text = 'private-receipt-contact-unique@example.test'; q.accept([u]);
    await until(() => q.count() === 0); await q.stop(); q.close();
    const { readFileSync } = await import('node:fs');
    assert.equal(readFileSync(f.file).includes(Buffer.from(u.message.text)), false);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('stale accepted cursor resets only after pending updates drain, then accepts a lower generation', async () => {
  let now = 1_000_000; const f = fixture({ now: () => now, cursorMaxAgeMs: 86400000 }); let q = f.open();
  try {
    q.accept([update(100, 11)]); q.close(); now += 1000; q = f.open(123, 999);
    assert.equal(q.offset(), 101); assert.equal(q.count(), 1);
    now += 86400000; const controller = new AbortController(); let ready = false;
    const waiting = q.prepareFetch(controller.signal).then(() => { ready = true; }); await tick();
    assert.equal(ready, false); assert.equal(q.offset(), 101);
    q.start(async () => {}); await waiting; assert.equal(q.offset(), 0);
    q.accept([update(3, 11)]); assert.equal(q.offset(), 4); await until(() => q.count() === 0);
    q.close(); q = f.open(123, 999); assert.equal(q.offset(), 4);
  } finally { await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('poison attempt budget survives restart, quarantines metadata only and unblocks stale inbox', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  let now = 1_000_000; const f = fixture({ capacity: 2, retryMs: 100, maxAttempts: 2, now: () => now, cursorMaxAgeMs: 86400000 }); let q = f.open();
  const contact = 'receipt-private-unique@example.test'; const first = update(1, 11); first.message.text = contact;
  try {
    q.accept([first, update(2, 22)]); let firstAttempts = 0;
    q.start(async u => { if (u.update_id === 1) { firstAttempts++; throw new Error(contact); } });
    await until(() => firstAttempts === 1); await tick(); await q.stop(); q.close(); q = null;
    const db1 = new DatabaseSync(f.file, { readOnly: true });
    assert.equal(db1.prepare('SELECT attempts FROM inbox WHERE update_id=1').get().attempts, 1); db1.close();
    now += 86400001; q = f.open(); const controller = new AbortController(); let ready = false;
    const waiting = q.prepareFetch(controller.signal).then(() => { ready = true; }); await tick(); assert.equal(ready, false);
    q.start(async u => { if (u.update_id === 1) throw new Error(contact); }); await waiting;
    assert.equal(q.offset(), 0); assert.equal(q.count(), 0);
    const db2 = new DatabaseSync(f.file, { readOnly: true });
    const quarantine = db2.prepare('SELECT * FROM quarantine').all(); db2.close();
    assert.equal(quarantine.length, 1); assert.equal(quarantine[0].update_id, 1); assert.equal(quarantine[0].attempts, 2);
    assert.doesNotMatch(JSON.stringify(quarantine), /receipt-private|@example|chat_key|payload/);
    const { readFileSync } = await import('node:fs'); assert.equal(readFileSync(f.file).includes(Buffer.from(contact)), false);
  } finally { if (q) { await q.stop(); q.close(); } rmSync(f.dir, { recursive: true, force: true }); }
});

test('429 respects retryAfter without exhausting poison budget or overtaking same-chat updates', async () => {
  const f = fixture({ retryMs: 10, maxAttempts: 1 }); const q = f.open(); const events = []; let first = true;
  try {
    q.start(async u => { events.push([u.update_id, Date.now()]); if (u.update_id === 1 && first) { first = false; throw Object.assign(new Error('private'), { status: 429, retryAfter: 1 }); } });
    q.accept([update(1, 11), update(2, 11), update(3, 22)]); await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(events.map(x => x[0]), [1, 3]);
    for (let i = 0; i < 150 && q.count(); i++) await tick();
    assert.equal(q.count(), 0); assert.deepEqual(events.map(x => x[0]), [1, 3, 1, 2]); assert.ok(events[2][1] - events[0][1] >= 1000);
  } finally { await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('429 persists a 60-second retry through restart without counting a failure', async () => {
  const { DatabaseSync } = await import('node:sqlite'); const f = fixture({ retryMs: 10, maxAttempts: 1 }); let q = f.open(), attempts = 0;
  try {
    const before = Date.now(); q.start(async () => { attempts++; throw Object.assign(new Error('private'), { status: 429, retryAfter: 60 }); }); q.accept([update(1)]);
    await until(() => attempts === 1); await tick(); await q.stop(); q.close();
    const db = new DatabaseSync(f.file, { readOnly: true }); const row = db.prepare('SELECT attempts, next_attempt_at FROM inbox').get(); db.close();
    assert.equal(row.attempts, 0); assert.ok(row.next_attempt_at >= before + 60000);
    q = f.open(); q.start(async () => { attempts++; }); await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(attempts, 1);
  } finally { await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('earlier inbox schema migrates without losing pending updates', async () => {
  const { DatabaseSync } = await import('node:sqlite'); const f = fixture();
  const db = new DatabaseSync(f.file); db.exec('CREATE TABLE metadata (bot_id INTEGER PRIMARY KEY, next_offset INTEGER NOT NULL, accepted_at INTEGER NOT NULL) STRICT; CREATE TABLE inbox (update_id INTEGER PRIMARY KEY, chat_key TEXT NOT NULL, payload TEXT NOT NULL) STRICT;');
  db.prepare('INSERT INTO metadata VALUES (123,2,?)').run(Date.now()); db.prepare('INSERT INTO inbox VALUES (1,?,?)').run('chat:1', JSON.stringify(update(1))); db.close();
  const q = f.open(); try { assert.equal(q.offset(), 2); const seen = []; q.start(async u => seen.push(u.update_id)); await until(() => q.count() === 0); assert.deepEqual(seen, [1]); }
  finally { await q.stop(); q.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('accepted update filter advances offset without persisting other chats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-filter-'));
  try {
    const q = openUpdateQueue(join(dir, 'queue.sqlite'), 123, 0, { acceptUpdate: u => u.message?.chat?.id === 11 });
    q.accept([update(1, 11), update(2, 22)]);
    assert.equal(q.offset(), 3); assert.equal(q.count(), 1); q.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
