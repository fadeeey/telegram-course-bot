import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomUUID } from 'node:crypto';
import { learningConfig } from './config.mjs';
import { machines, rules } from '../architecture/contracts.mjs';
const purchaseMachine = machines.find(machine => machine.id === 'purchase');
const fail = code => { throw Object.assign(new Error(code), { code }); };
export function openLearningStore(path, { now = Date.now, secret, config = {} } = {}) {
  if (!secret) fail('secret_required');
  config = { ...learningConfig, ...config };
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS learning_schema(version INTEGER PRIMARY KEY);
    INSERT OR IGNORE INTO learning_schema VALUES(1);
    CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY,name TEXT,username TEXT,first_seen INTEGER NOT NULL,last_seen INTEGER NOT NULL,source TEXT,audience TEXT,marketing INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS learning_sources(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER) STRICT;
    CREATE TABLE IF NOT EXISTS promo_codes(id TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,campaign TEXT NOT NULL,kind TEXT NOT NULL,use_limit INTEGER NOT NULL,expires_at INTEGER,buyer_id INTEGER,revoked INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS promo_attempts(buyer_id INTEGER PRIMARY KEY,count INTEGER NOT NULL,window_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,buyer_id INTEGER NOT NULL REFERENCES accounts(id),status TEXT NOT NULL,amount INTEGER NOT NULL,promo_id TEXT REFERENCES promo_codes(id),campaign TEXT,category TEXT NOT NULL,tariff_version INTEGER NOT NULL,snapshot TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,paid_at INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS learning_active_buyer ON orders(buyer_id) WHERE status IN ('pending','paid');
    CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,order_id TEXT UNIQUE NOT NULL REFERENCES orders(id),environment TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS enrollments(id TEXT PRIMARY KEY,order_id TEXT UNIQUE NOT NULL REFERENCES orders(id),buyer_id INTEGER NOT NULL,athlete_id INTEGER,shared_locked INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS participants(enrollment_id TEXT PRIMARY KEY REFERENCES enrollments(id),name TEXT,preferred TEXT,zone TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS learning_receipts(key TEXT PRIMARY KEY,account_id INTEGER NOT NULL,kind TEXT NOT NULL,reference TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,type TEXT NOT NULL,account_id INTEGER,created_at INTEGER NOT NULL,environment TEXT NOT NULL,data TEXT NOT NULL,dedupe_key TEXT UNIQUE);`);
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  let depth = 0;
  let sequence = 0;
  const tx = fn => {
    const nested = depth > 0;
    const savepoint = `learning_tx_${++sequence}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth++;
    try {
      const value = fn();
      if (value?.then) fail('async_transaction');
      db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return value;
    } catch (error) {
      db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally { depth--; }
  };
  try { tx(() => {
    if (!one("SELECT version FROM learning_schema WHERE version=2")) {
      run("ALTER TABLE accounts ADD COLUMN deleted_at INTEGER");
      run("INSERT INTO learning_schema VALUES (2)");
    }
    if (!one("SELECT version FROM learning_schema WHERE version=3")) {
      db.exec(`CREATE TABLE learning_catalogs (version INTEGER PRIMARY KEY, content TEXT NOT NULL) STRICT;
        CREATE TABLE learning_enrollment_catalogs (enrollment_id TEXT PRIMARY KEY REFERENCES enrollments(id),
          catalog_version INTEGER NOT NULL REFERENCES learning_catalogs(version)) STRICT;
        INSERT INTO learning_schema VALUES (3);`);
    }
    if (!one("SELECT version FROM learning_schema WHERE version=4")) {
      db.exec(`ALTER TABLE orders ADD COLUMN buyer_role TEXT CHECK (buyer_role IN ('parent','athlete'));
        ALTER TABLE enrollments ADD COLUMN buyer_role TEXT NOT NULL DEFAULT 'parent' CHECK (buyer_role IN ('parent','athlete'));
        ALTER TABLE enrollments ADD COLUMN parent_id INTEGER;
        CREATE UNIQUE INDEX enrollment_invited_parent ON enrollments(parent_id) WHERE parent_id IS NOT NULL;
        UPDATE orders SET buyer_role='parent' WHERE status='paid';
        INSERT INTO learning_schema VALUES (4);`);
    }
    if (!one("SELECT version FROM learning_schema WHERE version=5")) {
      db.exec(`ALTER TABLE promo_codes ADD COLUMN percent INTEGER CHECK (percent BETWEEN 1 AND 100);
        INSERT INTO learning_schema VALUES (5);`);
    }
    if (!one("SELECT version FROM learning_schema WHERE version=6")) {
      db.exec(`ALTER TABLE promo_codes ADD COLUMN unlimited INTEGER NOT NULL DEFAULT 0 CHECK(unlimited IN (0,1));
        ALTER TABLE promo_codes ADD COLUMN description TEXT;
        ALTER TABLE promo_codes ADD COLUMN fixed_amount INTEGER;
        INSERT INTO learning_schema VALUES (6);`);
    }
    run("INSERT OR IGNORE INTO learning_receipts SELECT 'payment:' || o.id,o.buyer_id,'payment',o.id,COALESCE(o.paid_at,o.created_at) FROM orders o WHERE o.status='paid'");
    const ids = config.lessons.map(lesson => lesson.id);
    if (!ids.length || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length || !Number.isSafeInteger(config.pauseMs) || config.pauseMs < 0) fail('invalid_catalog');
    const content = JSON.stringify({ lessons: config.lessons, pauseMs: config.pauseMs });
    const existing = one("SELECT content FROM learning_catalogs WHERE version=?", config.catalogVersion);
    if (existing && existing.content !== content) fail("catalog_version_conflict");
    run("INSERT OR IGNORE INTO learning_catalogs VALUES (?,?)", config.catalogVersion, content);
    run("INSERT OR IGNORE INTO learning_enrollment_catalogs SELECT id,? FROM enrollments", config.catalogVersion);
  }); } catch (error) { db.close(); throw error; }
  const curriculum = (enrollmentId) => {
    const row = one(`SELECT c.content FROM learning_enrollment_catalogs e
      JOIN learning_catalogs c ON c.version=e.catalog_version WHERE e.enrollment_id=?`, enrollmentId);
    return row ? JSON.parse(row.content) : { lessons: config.lessons, pauseMs: config.pauseMs };
  };
  const hash = value => createHmac('sha256', secret).update(String(value).trim().toUpperCase()).digest('hex');
  const event = (type, accountId = null, data = {}, dedupeKey = null) => run('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?)', randomUUID(), type, accountId, now(), config.environment, JSON.stringify(data), dedupeKey);
  const account = id => one('SELECT * FROM accounts WHERE id=?', id);
  const joined = id => one("SELECT e.id FROM enrollments e JOIN orders o ON o.id=e.order_id WHERE o.status IN ('paid','granted') AND e.buyer_id<>? AND (e.athlete_id=? OR e.parent_id=?)", id, id, id);
  const purchaseEligibility = id => {
    return rules.find(rule => rule.id === 'purchase-eligibility').evaluate({
      deleted: account(id)?.deleted_at != null, family: Boolean(joined(id)),
      owned: Boolean(one("SELECT id FROM orders WHERE buyer_id=? AND status IN ('paid','granted')", id)),
    });
  };
  const validBuyerRole = (role) => role === "parent" || role === "athlete";
  const observe = (user, source) => tx(() => {
    const id = Number(user.id); if (!Number.isSafeInteger(id) || id <= 0) fail('invalid_account');
    const previous = account(id);
    if (previous?.deleted_at != null) return previous;
    const known = config.sources.includes(source) || (typeof source === 'string' &&
      one('SELECT 1 FROM learning_sources WHERE id=?', source));
    const safeSource = previous?.source ?? (known ? source : 'direct');
    run('INSERT INTO accounts(id,name,username,first_seen,last_seen,source) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username,last_seen=excluded.last_seen', id, user.name ?? user.first_name ?? previous?.name ?? null, user.username === undefined && !user.name ? previous?.username ?? null : user.username ?? null, now(), now(), safeSource);
    event(previous ? 'interaction' : 'registration', id, { source: safeSource });
    return account(id);
  });
  const transitionOrder = (order, to) => {
    const transition = purchaseMachine.transition(order.status, to);
    if (!transition) fail('order_inactive');
    const result = run("UPDATE orders SET status=? WHERE id=? AND status=?", to, order.id, order.status);
    if (!result.changes) fail('order_inactive');
    event('architecture_transition', order.buyer_id, {machineId:'purchase',transitionId:transition.id,
      ruleIds:transition.ruleIds,effects:transition.effects,orderId:order.id});
    return result;
  };
  const expire = () => tx(() => {
    const expired = all("SELECT * FROM orders WHERE status='pending' AND expires_at<=?", now());
    for (const order of expired) transitionOrder(order, 'expired');
    return {changes:expired.length};
  });
  const createPromo = ({ code, campaign, limit = 1, expiresAt = null, buyerId = null, kind = 'single', percent = null, unlimited = false, description = null, fixedAmount = null }) => {
    if (typeof unlimited !== 'boolean' || (unlimited && kind !== 'group') || (description !== null && (typeof description !== 'string' || description.length > 500)) || (fixedAmount !== null && (fixedAmount !== 299900 || percent !== null)) || typeof code !== 'string' || !code.trim() || !campaign || !Number.isSafeInteger(limit) || limit < 1 || !['single','group'].includes(kind) || (kind === 'single' && limit !== 1) || (percent !== null && (!Number.isInteger(percent) || percent < 1 || percent > 100)) || (buyerId !== null && (!Number.isSafeInteger(buyerId) || buyerId <= 0)) || (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now()))) fail('invalid_promo');
    const id = randomUUID(); run('INSERT INTO promo_codes(id,hash,campaign,kind,use_limit,expires_at,buyer_id,percent,unlimited,description,fixed_amount) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, hash(code), campaign, kind, limit, expiresAt, buyerId, percent, Number(unlimited), description, fixedAmount); return id;
  };
  const promoUses = (promoId, excludeId = '') => {
    const providerExists = one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_provider_invoices'");
    const uncertain = providerExists ? " OR EXISTS (SELECT 1 FROM learning_provider_invoices i WHERE i.order_id=o.id AND i.payment_id IS NULL AND i.resolution<>'closed_unpaid' AND (i.invoice IS NOT NULL OR i.issue_attempted=1))" : '';
    return one(`SELECT count(*) n FROM orders o WHERE o.promo_id=? AND o.id<>? AND (o.status IN ('paid','refunded','granted','revoked') OR (o.status='pending' AND o.expires_at>?)${uncertain})`, promoId, excludeId, now()).n;
  };
  const promo = (buyerId, code) => {
    const p = one('SELECT * FROM promo_codes WHERE hash=?', hash(code));
    if (!p || p.revoked || (p.expires_at !== null && p.expires_at <= now()) || (p.buyer_id !== null && p.buyer_id !== buyerId)) fail('invalid_promo');
    if ((p.percent !== null || p.fixed_amount !== null) && one("SELECT 1 FROM orders WHERE promo_id=? AND buyer_id=? AND status IN ('paid','refunded','granted','revoked')", p.id, buyerId)) fail('invalid_promo');
    if (!p.unlimited && promoUses(p.id) >= p.use_limit) fail('promo_exhausted'); return p;
  };
  const snapshotFor = p => { const value = { amount: p ? (p.percent === null ? (p.fixed_amount ?? config.amdPrice) : Math.round(config.standardPrice * (100 - p.percent) / 100)) : config.standardPrice, category: p ? (p.percent === null ? 'amd' : 'promotion') : 'standard', campaign: p?.campaign ?? null, promo_id: p?.id ?? null, tariff_version: config.tariffVersion }; return { ...value, snapshot: createHmac('sha256', secret).update(JSON.stringify(value)).digest('hex') }; };
  const checkBuyer = (buyerId) => {
    if (!account(buyerId) || account(buyerId).deleted_at != null) fail('account_required');
  };
  const recordPromoAttempt = (buyerId) => tx(() => {
    checkBuyer(buyerId);
    const attempt = one('SELECT * FROM promo_attempts WHERE buyer_id=?', buyerId);
    const ongoing = attempt && attempt.window_at + config.promoAttemptWindowMs > now();
    if (ongoing && attempt.count >= config.promoAttemptLimit) fail('promo_rate_limit');
    run(`INSERT INTO promo_attempts VALUES (?,?,?)
      ON CONFLICT(buyer_id) DO UPDATE SET count=excluded.count,window_at=excluded.window_at`,
    buyerId, ongoing ? attempt.count + 1 : 1, ongoing ? attempt.window_at : now());
  });
  const offer = (buyerId, code) => {
    checkBuyer(buyerId);
    if (!code) return snapshotFor();
    recordPromoAttempt(buyerId);
    return snapshotFor(promo(buyerId, code));
  };
  const pendingOrder = (buyerId) => one("SELECT * FROM orders WHERE buyer_id=? AND status='pending' AND expires_at>?", buyerId, now());
  const checkout = (buyerId, options = {}) => {
    const { code, cancel, replace, snapshot, buyerRole } = options;
    if (buyerRole != null && !validBuyerRole(buyerRole)) fail("buyer_role_required");
    if (code && !cancel) recordPromoAttempt(buyerId);
    return tx(() => {
      expire();
      checkBuyer(buyerId);
      if (joined(buyerId)) fail('athlete_already_joined');
      if (cancel) {
        const order = one("SELECT * FROM orders WHERE id=? AND buyer_id=? AND status='pending'", cancel, buyerId);
        if (order) transitionOrder(order, 'cancelled');
        return one('SELECT * FROM orders WHERE id=? AND buyer_id=?', cancel, buyerId);
      }
      if (one("SELECT 1 FROM orders WHERE buyer_id=? AND status='granted'", buyerId)) fail('course_already_open');
      const current = one("SELECT * FROM orders WHERE buyer_id=? AND status IN ('pending','paid')", buyerId);
      if (replace) {
        if (current?.id !== replace || current.status !== 'pending') fail('stale_offer');
        if ((!code && !current.promo_id) ||
          (code && current.promo_id && one("SELECT id FROM promo_codes WHERE id=? AND hash=?", current.promo_id, hash(code)))) return current;
        // Cancellation and the new reservation are one transaction. An invalid code leaves the old order usable.
        transitionOrder(current, 'cancelled');
      } else if (current) return current;
      if (one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_provider_invoices'") && one("SELECT 1 FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id WHERE i.owner_id=? AND o.status IN ('expired','cancelled') AND i.payment_id IS NULL AND i.resolution<>'closed_unpaid' AND (i.invoice IS NOT NULL OR i.issue_attempted=1) LIMIT 1", buyerId)) fail('provider_unresolved');
      const selected = snapshotFor(code ? promo(buyerId, code) : undefined);
      if (snapshot && snapshot !== selected.snapshot) fail('stale_offer');
      const id = randomUUID();
      run('INSERT INTO orders(id,buyer_id,status,amount,promo_id,campaign,category,tariff_version,snapshot,created_at,expires_at,buyer_role) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        id, buyerId, 'pending', selected.amount, selected.promo_id, selected.campaign, selected.category, selected.tariff_version, selected.snapshot,
        now(), now() + config.orderTtlMs, current?.buyer_role ?? buyerRole ?? null);
      event('checkout', buyerId, { order_id: id, category: selected.category, campaign: selected.campaign });
      return one('SELECT * FROM orders WHERE id=?', id);
    });
  };
  function selectBuyerRole(buyerId, orderId, role) {
    if (!validBuyerRole(role)) fail("buyer_role_required");
    return tx(() => {
      checkBuyer(buyerId);
      const order = pendingOrder(buyerId);
      if (order?.id !== orderId) fail("order_inactive");
      run("UPDATE orders SET buyer_role=? WHERE id=?", role, orderId);
      return one("SELECT * FROM orders WHERE id=?", orderId);
    });
  }
  const pay = (buyerId, orderId, options = {}) => tx(() => {
    const { paymentId = orderId, expectedRole } = options;
    expire();
    if (!account(buyerId) || account(buyerId).deleted_at != null) fail('account_required');
    const order = one('SELECT * FROM orders WHERE id=? AND buyer_id=?', orderId, buyerId);
    if (!order) fail('order_not_found');
    if (order.amount <= 0) fail('free_promotion_requires_redemption');
    if (order.status === 'paid') {
      if (Object.hasOwn(options, 'paymentId') && !one('SELECT id FROM payments WHERE order_id=? AND id=?', orderId, `${config.environment}:${paymentId}`)) fail('payment_conflict');
      return one('SELECT * FROM enrollments WHERE order_id=?', orderId);
    }
    if (order.status !== 'pending' && !(options.verifiedExpired === true && order.status === 'expired')) fail('order_inactive');
    if (order.status === 'expired' && one("SELECT id FROM orders WHERE buyer_id=? AND id<>? AND status IN ('pending','paid','granted')", buyerId, orderId)) fail('payment_conflict');
    if (!validBuyerRole(order.buyer_role)) fail("buyer_role_required");
    if (expectedRole && order.buyer_role !== expectedRole) fail("buyer_role_changed");
    if (joined(buyerId)) fail('athlete_already_joined');
    if (order.promo_id && one("SELECT 1 FROM promo_codes p JOIN orders prior ON prior.promo_id=p.id WHERE p.id=? AND (p.percent IS NOT NULL OR p.fixed_amount IS NOT NULL) AND prior.buyer_id=? AND prior.id<>? AND prior.status IN ('paid','refunded','granted','revoked')", order.promo_id, buyerId, order.id)) fail('invalid_promo');
    if (order.status === 'expired' && order.promo_id) {
      const p = one('SELECT use_limit,unlimited FROM promo_codes WHERE id=?', order.promo_id);
      const used = promoUses(order.promo_id, order.id);
      if (!p || (!p.unlimited && used >= p.use_limit)) fail('promo_exhausted');
    }
    if (one('SELECT * FROM payments WHERE id=?', `${config.environment}:${paymentId}`)) fail('payment_conflict');
    const id = randomUUID();
    run('INSERT INTO payments VALUES(?,?,?,?)', `${config.environment}:${paymentId}`, orderId, config.environment, now());
    transitionOrder(order, 'paid');
    run("UPDATE orders SET paid_at=? WHERE id=?", now(), orderId);
    run('INSERT INTO enrollments(id,order_id,buyer_id,created_at,buyer_role,athlete_id) VALUES(?,?,?,?,?,?)',
      id, orderId, buyerId, now(), order.buyer_role, order.buyer_role === "athlete" ? buyerId : null);
    run("INSERT INTO learning_enrollment_catalogs VALUES (?,?)", id, config.catalogVersion);
    run('INSERT INTO participants(enrollment_id,zone,updated_at) VALUES(?,?,?)', id, config.zone, now());
    run("UPDATE accounts SET audience=?,marketing=0 WHERE id=?", order.buyer_role === "athlete" ? "athlete" : "adult", buyerId);
    event('payment', buyerId, { order_id: orderId, category: order.category, campaign: order.campaign, buyer_role: order.buyer_role }, `payment:${orderId}`);
    run('INSERT OR IGNORE INTO learning_receipts VALUES(?,?,?,?,?)', `payment:${orderId}`, buyerId, 'payment', orderId, now());
    return one('SELECT * FROM enrollments WHERE id=?', id);
  });
  return { db, now, config, secret, one, all, run, tx, close: () => db.close(), account, observe, event, curriculum, purchaseEligibility, createPromo, promoUses, offer, pendingOrder, checkout, selectBuyerRole, pay, expire, transitionOrder, revokePromo: id => run('UPDATE promo_codes SET revoked=1 WHERE id=?', id) };
}
