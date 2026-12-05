import { createLearningApplication } from '../learning/app.mjs';
import { learningConfig } from '../learning/config.mjs';

// An isolated simulation of the same handlers and queue used by the bot.
export function createArchitectureSession({ now, startAt, config = {} } = {}) {
  const initial = Number(startAt ?? (typeof now === 'function' ? now() : now) ?? Date.now());
  if (!Number.isFinite(initial)) throw new TypeError('Invalid start time');
  let clock = initial, app, trace, sent;
  function init() {
    trace = []; sent = [];
    const lessons = config.lessons ?? learningConfig.lessons;
    const media = new Map(lessons.flatMap(l => [[l.clip, {}], ['notes-' + l.id, {}]]));
    app = createLearningApplication(':memory:', {secret:'architecture-session-only', botId:1, username:'LocalBot', media,
      adminIds:new Set([999]), enabled:true, now:() => clock, config});
  }
  init();
  function inspect(accountId) {
    const account = app.store.account(accountId) ?? null;
    const access = app.family.access(accountId) ?? null;
    return { account, access, course: access ? app.blocks.overview(accountId) : null,
      order: app.store.pendingOrder(accountId) ?? null,
      events: app.store.all('SELECT type,created_at,data FROM events WHERE account_id=? ORDER BY rowid', accountId).map(e => ({...e,data:JSON.parse(e.data)})),
      trace: trace.filter(x => x.accountId === accountId), sent: sent.filter(x => x.chat_id === accountId) };
  }
  function jobs() { return app.store.all('SELECT * FROM outbox ORDER BY due_at,key').map(j => ({...j,data:JSON.parse(j.data)})); }
  return {
    dispatch({accountId, action, input, updateId}) {
      if (!Number.isSafeInteger(accountId) || accountId <= 0 || typeof action !== 'string') throw new TypeError('Invalid dispatch');
      const before = app.store.one('SELECT COALESCE(max(rowid),0) n FROM events').n;
      const result = app.handle(accountId, action, input, {updateId});
      const events = app.store.all('SELECT type,account_id,created_at,data FROM events WHERE rowid>? ORDER BY rowid', before)
        .map(e => ({id:e.type, accountId:e.account_id, at:e.created_at, data:JSON.parse(e.data)}));
      const transitions = events.filter(e => e.id === 'architecture_transition').map(e => e.data);
      const entry = {at:clock, accountId, action, input: input ?? null, updateId: updateId ?? null, events, transitions, result: result ?? null};
      trace.push(entry);
      return {result: entry.result, trace: entry};
    },
    advance(ms) { if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Invalid duration'); clock += ms; app.store.expire(); app.reminders.plan(); return clock; },
    inspect, jobs,
    async deliver({failure} = {}) {
      app.reminders.plan();
      const before = app.store.one('SELECT COALESCE(max(rowid),0) n FROM events').n;
      await app.outbox.tick(async (_method, fields) => {
        if (failure) throw Object.assign(new Error('mock transport failure'), typeof failure === 'object' ? failure : {});
        sent.push(fields); return {message_id:sent.length};
      }, app.prepareNotice);
      const transitions = app.store.all("SELECT data FROM events WHERE rowid>? AND type='architecture_transition' ORDER BY rowid", before).map(e => JSON.parse(e.data));
      return {jobs:jobs(), sent:[...sent], transitions};
    },
    reset() { app.close(); clock = initial; init(); return clock; },
    close() { app.close(); },
  };
}
