import { chmodSync, existsSync, openSync, closeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// One database per bot token identity; an accepted offset and its payloads commit together.
export function openUpdateQueue(file, botId, initialOffset = 0, { capacity = 200, concurrency = 4, retryMs = 1000, maxAttempts = 5, now = Date.now, cursorMaxAgeMs = 86400000, acceptUpdate = () => true } = {}) {
  if (!Number.isSafeInteger(botId) || botId <= 0 || !Number.isSafeInteger(initialOffset) || initialOffset < 0 || !Number.isInteger(capacity) || capacity < 1 || !Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('Invalid update queue settings');
  if (!existsSync(file)) closeSync(openSync(file, 'wx', 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS metadata (bot_id INTEGER PRIMARY KEY, next_offset INTEGER NOT NULL, accepted_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS inbox (update_id INTEGER PRIMARY KEY, chat_key TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS quarantine (id INTEGER PRIMARY KEY, update_id INTEGER NOT NULL, quarantined_at INTEGER NOT NULL, attempts INTEGER NOT NULL, error_class TEXT NOT NULL, status INTEGER) STRICT;`);
  if (!db.prepare('PRAGMA table_info(metadata)').all().some(column => column.name === 'accepted_at')) db.exec('ALTER TABLE metadata ADD COLUMN accepted_at INTEGER NOT NULL DEFAULT 0');
  const inboxColumns = db.prepare('PRAGMA table_info(inbox)').all().map(column => column.name);
  if (!inboxColumns.includes('attempts')) db.exec('ALTER TABLE inbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
  if (!inboxColumns.includes('next_attempt_at')) db.exec('ALTER TABLE inbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0');
  const existing = db.prepare('SELECT bot_id FROM metadata').all();
  if (existing.length && (existing.length !== 1 || existing[0].bot_id !== botId)) { db.close(); throw new Error('Update queue belongs to another bot'); }
  db.prepare('INSERT OR IGNORE INTO metadata (bot_id, next_offset, accepted_at) VALUES (?, ?, ?)').run(botId, initialOffset, now());
  const offsetQuery = db.prepare('SELECT next_offset, accepted_at FROM metadata WHERE bot_id=?');
  const countQuery = db.prepare('SELECT count(*) AS count FROM inbox');
  const insert = db.prepare('INSERT OR IGNORE INTO inbox (update_id, chat_key, payload) VALUES (?, ?, ?)');
  const updateOffset = db.prepare('UPDATE metadata SET next_offset=?, accepted_at=? WHERE bot_id=?');
  const remove = db.prepare('DELETE FROM inbox WHERE update_id=?');
  const rows = db.prepare('SELECT update_id, chat_key, payload, attempts, next_attempt_at FROM inbox ORDER BY update_id');
  const retryUpdate = db.prepare('UPDATE inbox SET attempts=?, next_attempt_at=? WHERE update_id=?');
  const quarantineInsert = db.prepare('INSERT INTO quarantine (update_id, quarantined_at, attempts, error_class, status) VALUES (?, ?, ?, ?, ?)');
  const active = new Map(), waiters = new Set();
  let handler, stopping = false, timer;
  const wake = () => { for (const fn of waiters) fn(); waiters.clear(); };
  const count = () => countQuery.get().count;
  const offset = () => offsetQuery.get(botId).next_offset;
  const stale = () => { const m = offsetQuery.get(botId); return m.next_offset > 0 && now() - m.accepted_at >= cursorMaxAgeMs; };
  function chatKey(update) {
    const id = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? update.callback_query?.from?.id ?? update.my_chat_member?.chat?.id;
    return Number.isSafeInteger(id) ? `chat:${id}` : 'unroutable';
  }
  function pump() {
    if (!handler || stopping) return;
    clearTimeout(timer); timer = undefined;
    let nextRetry = Infinity;
    const seen = new Set();
    for (const row of rows.all()) {
      if (seen.has(row.chat_key)) continue;
      seen.add(row.chat_key);
      if (active.has(row.chat_key)) continue;
      if (row.next_attempt_at > now()) { nextRetry = Math.min(nextRetry, row.next_attempt_at); continue; }
      if (active.size >= concurrency) break;
      const task = Promise.resolve().then(() => handler(JSON.parse(row.payload))).then(() => {
        remove.run(row.update_id); wake();
      }, (error) => {
        const status = Number.isInteger(error?.status) && error.status >= 0 && error.status <= 599 ? error.status : null;
        const rateLimited = status === 429;
        const attempts = row.attempts + (rateLimited ? 0 : 1);
        if (!rateLimited && attempts >= maxAttempts) {
          db.exec('BEGIN IMMEDIATE');
          try {
            quarantineInsert.run(row.update_id, now(), attempts, status === null ? 'handler' : 'status', status);
            remove.run(row.update_id);
            db.exec('DELETE FROM quarantine WHERE id NOT IN (SELECT id FROM quarantine ORDER BY id DESC LIMIT 500)');
            db.exec('COMMIT');
          } catch (failure) { db.exec('ROLLBACK'); throw failure; }
          console.warn(`Telegram update ${row.update_id} помещён в карантин после ${attempts} попыток.`);
          wake();
        } else {
          const backoff = Math.min(retryMs * 2 ** Math.min(Math.max(attempts - 1, 0), 10), 30000);
          const retryAfter = rateLimited && Number.isFinite(error?.retryAfter) && error.retryAfter > 0 ? error.retryAfter * 1000 : 0;
          const delay = Math.min(Number.MAX_SAFE_INTEGER - now(), Math.max(backoff, retryAfter));
          retryUpdate.run(attempts, now() + delay, row.update_id);
          console.warn('Не удалось обработать Telegram update; повторим без изменения порядка чата.');
        }
      }).finally(() => { active.delete(row.chat_key); wake(); pump(); });
      active.set(row.chat_key, task);
    }
    if (Number.isFinite(nextRetry)) timer = setTimeout(pump, Math.min(2147483647, Math.max(1, nextRetry - now())));
  }
  return {
    offset, count,
    accept(updates) {
      if (!Array.isArray(updates)) throw new Error('Invalid Telegram update batch');
      const start = offset(); let next = start;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const update of updates) {
          if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 || update.update_id >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid Telegram update ID');
          if (update.update_id < start) continue;
          if (acceptUpdate(update)) insert.run(update.update_id, chatKey(update), JSON.stringify(update));
          next = Math.max(next, update.update_id + 1);
        }
        if (count() > capacity) throw new Error('Telegram update queue capacity exceeded');
        if (next > start) updateOffset.run(next, now(), botId); db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      pump(); return next;
    },
    start(fn) { if (handler) throw new Error('Update queue already started'); handler = fn; pump(); },
    async prepareFetch(signal) {
      while (!signal.aborted) {
        const size = count();
        if (stale() && size === 0) {
          db.exec('BEGIN IMMEDIATE');
          try { if (count() === 0 && stale()) updateOffset.run(0, now(), botId); db.exec('COMMIT'); }
          catch (error) { db.exec('ROLLBACK'); throw error; }
          continue;
        }
        if (size < capacity && !(stale() && size > 0)) return;
        await new Promise(resolve => {
          const done = () => { waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
          waiters.add(done); signal.addEventListener('abort', done, { once: true });
          if (signal.aborted || (count() < capacity && !(stale() && count() > 0))) done();
        });
      }
    },
    async waitForSpace(signal) { return this.prepareFetch(signal); },
    async stop() { stopping = true; clearTimeout(timer); wake(); await Promise.allSettled([...active.values()]); },
    close() { if (active.size) throw new Error('Update queue is active'); db.close(); },
  };
}
