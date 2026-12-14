import { randomUUID } from 'node:crypto';
import { migrate } from './ui.mjs';

// Orders with these statuses are non-financial records used to satisfy enrollment's order FK.
export function createGrants(store, { family, outbox, authorize = () => false } = {}) {
  migrate(store, 'learning-grants-1', `
    CREATE TABLE learning_grant_audit (
      id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollments(id),
      target_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, operation TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);
  const requireOwner = actor => { if (!Number.isSafeInteger(actor) || !authorize(actor)) throw new Error('Недостаточно прав.'); };
  const validId = id => Number.isSafeInteger(id) && id > 0;
  const grant = (actor, target, role = 'athlete') => store.tx(() => {
    requireOwner(actor);
    if (!validId(target) || !['athlete', 'parent'].includes(role)) throw new Error('Некорректный получатель или роль.');
    if (store.account(target)?.deleted_at != null) throw new Error('Аккаунт удалён.');
    if (family.access(target) || store.one("SELECT 1 FROM orders WHERE buyer_id=? AND status IN ('pending','paid','granted')", target)) throw new Error('У аккаунта уже есть доступ или активный заказ.');
    if (store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_provider_invoices'") && store.one(`SELECT 1 FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id WHERE i.owner_id=? AND o.status IN ('expired','cancelled') AND i.payment_id IS NULL AND i.resolution<>'closed_unpaid' AND (i.invoice IS NOT NULL OR i.issue_attempted=1)`,target)) throw new Error('Статус предыдущего счёта уточняется.');
    const old = store.one("SELECT e.* FROM enrollments e JOIN orders o ON o.id=e.order_id WHERE e.buyer_id=? AND o.status='revoked' AND o.category='manual_grant' ORDER BY e.rowid DESC LIMIT 1", target);
    if (store.one('SELECT 1 FROM family_links WHERE account_id=? AND active=1 AND enrollment_id<>?', target, old?.id ?? '')) throw new Error('Аккаунт уже связан с семейным доступом.');
    if (old && store.one(`SELECT 1 FROM family_links l JOIN enrollments e ON e.id=l.enrollment_id
      WHERE l.enrollment_id=? AND l.active=1 AND (EXISTS (SELECT 1 FROM orders o WHERE o.buyer_id=l.account_id AND o.status IN ('pending','paid','granted'))
      OR EXISTS (SELECT 1 FROM family_links other JOIN enrollments oe ON oe.id=other.enrollment_id JOIN orders oo ON oo.id=oe.order_id WHERE other.account_id=l.account_id AND other.active=1 AND other.enrollment_id<>e.id AND oo.status IN ('paid','granted')))`, old.id)) throw new Error('У связанного участника уже есть доступ или активный заказ.');
    if (old && old.buyer_role !== role) throw new Error('Повторная выдача должна сохранить прежнюю роль.');
    if (!store.account(target)) store.observe({ id: target });
    let enrollment = old;
    if (old) {
      store.run("UPDATE orders SET status='granted' WHERE id=? AND status='revoked' AND category='manual_grant'", old.order_id);
    } else {
      const order = randomUUID(), id = randomUUID(), at = store.now();
      store.run(`INSERT INTO orders(id,buyer_id,status,amount,category,tariff_version,snapshot,created_at,expires_at,buyer_role)
        VALUES(?,?,'granted',0,'manual_grant',?,'',?,?,?)`, order, target, store.config.tariffVersion, at, at, role);
      store.run('INSERT INTO enrollments(id,order_id,buyer_id,created_at,buyer_role,athlete_id) VALUES(?,?,?,?,?,?)', id, order, target, at, role, role === 'athlete' ? target : null);
      store.run('INSERT INTO learning_enrollment_catalogs VALUES (?,?)', id, store.config.catalogVersion);
      store.run('INSERT INTO participants(enrollment_id,zone,updated_at) VALUES(?,?,?)', id, store.config.zone, at);
      enrollment = store.one('SELECT * FROM enrollments WHERE id=?', id);
    }
    const auditId = randomUUID();
    store.run('INSERT INTO learning_grant_audit VALUES(?,?,?,?,?,?)', auditId, enrollment.id, target, actor, 'grant', store.now());
    outbox.enqueue({ key: `grant-open:${auditId}`, recipient: target, kind: 'grant-open', data: { enrollment_id: enrollment.id, audit_id: auditId } });
    return enrollment;
  });
  const revoke = (actor, target) => store.tx(() => {
    requireOwner(actor);
    if (!validId(target)) throw new Error('Некорректный получатель.');
    const enrollment = store.one(`SELECT e.* FROM enrollments e JOIN orders o ON o.id=e.order_id
      WHERE e.buyer_id=? AND o.status='granted' AND o.category='manual_grant'`, target);
    if (!enrollment) throw new Error('Активная ручная выдача не найдена.');
    family.revokeGrantLinks(enrollment,actor);
    store.run("UPDATE orders SET status='revoked' WHERE id=? AND status='granted' AND category='manual_grant'", enrollment.order_id);
    store.run('INSERT INTO learning_grant_audit VALUES(?,?,?,?,?,?)', randomUUID(), enrollment.id, target, actor, 'revoke', store.now());
    return enrollment;
  });
  const redeemPromotion = (buyer, orderId, expectedRole) => store.tx(() => {
    if (!validId(buyer) || !['athlete', 'parent'].includes(expectedRole) || !store.account(buyer) || store.account(buyer).deleted_at != null) throw new Error('Некорректный покупатель или роль.');
    const order = store.one("SELECT * FROM orders WHERE id=? AND buyer_id=? AND category='promotion' AND amount=0", orderId, buyer);
    if (!order || order.buyer_role !== expectedRole) throw new Error('Промокод или роль недоступны.');
    if (order.status === 'granted') return store.one('SELECT * FROM enrollments WHERE order_id=?', order.id);
    if (order.status !== 'pending' || order.expires_at <= store.now() || family.access(buyer) || store.purchaseEligibility(buyer) !== 'available') throw new Error('Заказ больше недоступен.');
    const promo = store.one('SELECT * FROM promo_codes WHERE id=?', order.promo_id);
    if (!promo || promo.percent !== 100 || promo.revoked || (promo.expires_at !== null && promo.expires_at <= store.now()) || (promo.buyer_id !== null && promo.buyer_id !== buyer)) throw new Error('Промокод больше недоступен.');
    if (store.one("SELECT 1 FROM orders WHERE promo_id=? AND buyer_id=? AND id<>? AND status IN ('paid','refunded','granted','revoked')", promo.id, buyer, order.id)) throw new Error('Промокод уже использован.');
    if (store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_provider_invoices'") && store.one(`SELECT 1 FROM learning_provider_invoices i JOIN orders o ON o.id=i.order_id
      WHERE i.owner_id=? AND (i.order_id=? OR (o.status IN ('expired','cancelled') AND i.payment_id IS NULL AND i.resolution<>'closed_unpaid' AND (i.invoice IS NOT NULL OR i.issue_attempted=1)))`, buyer, order.id)) throw new Error('Есть неподтверждённый платёжный счёт.');
    const id = randomUUID(), at = store.now(), auditId = randomUUID();
    store.run("UPDATE orders SET status='granted' WHERE id=? AND status='pending'", order.id);
    store.run('INSERT INTO enrollments(id,order_id,buyer_id,created_at,buyer_role,athlete_id) VALUES(?,?,?,?,?,?)', id, order.id, buyer, at, expectedRole, expectedRole === 'athlete' ? buyer : null);
    store.run('INSERT INTO learning_enrollment_catalogs VALUES (?,?)', id, store.config.catalogVersion);
    store.run('INSERT INTO participants(enrollment_id,zone,updated_at) VALUES(?,?,?)', id, store.config.zone, at);
    store.run('UPDATE accounts SET audience=?,marketing=0 WHERE id=?', expectedRole === 'athlete' ? 'athlete' : 'adult', buyer);
    store.run('INSERT INTO learning_grant_audit VALUES(?,?,?,?,?,?)', auditId, id, buyer, buyer, 'promotion', at);
    outbox.enqueue({ key: `grant-open:${auditId}`, recipient: buyer, kind: 'grant-open', data: { enrollment_id:id, audit_id:auditId } });
    return store.one('SELECT * FROM enrollments WHERE id=?', id);
  });
  return { grant, revoke, redeemPromotion };
}
