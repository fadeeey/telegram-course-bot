import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lessons } from "./course.mjs";

const hour = 60 * 60 * 1000;

export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const hash = (value) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(24).toString("base64url");

export function openStore(path, { sequential = false, singleEnrollment = false, now = Date.now,
  catalog = lessons, price = 100000, externalPayments = false } = {}) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");

  const read = (sql, ...args) => db.prepare(sql).get(...args);
  const list = (sql, ...args) => db.prepare(sql).all(...args);
  const write = (sql, ...args) => db.prepare(sql).run(...args);

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  transaction(() => {
    const { user_version: version } = read("PRAGMA user_version");
    if (version === 4) return;
    if (![0, 1, 2, 3].includes(version)) throw new Error("Неизвестная версия базы: " + version);
    if (version === 0) db.exec(`
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE orders (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, course_id TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK(amount > 0), currency TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'paid', 'refunded')),
        paid_at INTEGER, access_expires_at INTEGER,
        UNIQUE (owner_id, course_id)
      ) STRICT;
      CREATE TABLE attempts (
        id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
        status TEXT NOT NULL CHECK(status IN ('pending', 'paid', 'refunded'))
      ) STRICT;
      CREATE TABLE payments (
        id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES attempts(id),
        amount INTEGER NOT NULL, currency TEXT NOT NULL, received_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE viewers (
        id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
        slot TEXT NOT NULL CHECK(slot IN ('adult', 'child')), account_id TEXT NOT NULL,
        last_lesson TEXT, UNIQUE (order_id, slot), UNIQUE (order_id, account_id)
      ) STRICT;
      CREATE TABLE invites (
        id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
        token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, closed_at INTEGER,
        accepted_request_id TEXT
      ) STRICT;
      CREATE UNIQUE INDEX active_invite ON invites(order_id) WHERE closed_at IS NULL;
      CREATE TABLE invite_requests (
        id TEXT PRIMARY KEY, invite_id TEXT NOT NULL REFERENCES invites(id),
        account_id TEXT NOT NULL, code TEXT NOT NULL, UNIQUE (invite_id, account_id),
        UNIQUE (invite_id, code)
      ) STRICT;
      CREATE TABLE progress (
        viewer_id TEXT NOT NULL REFERENCES viewers(id), lesson_id TEXT NOT NULL,
        completed_at INTEGER NOT NULL, PRIMARY KEY (viewer_id, lesson_id)
      ) STRICT;
    `);
    if (version === 2) db.exec("ALTER TABLE feedback RENAME TO feedback_v2");
    if (version < 3) db.exec(`
      ALTER TABLE invite_requests ADD COLUMN rejected_at INTEGER;
      CREATE TABLE feedback (
        account_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('demo', 'course', 'decline')),
        choice TEXT NOT NULL,
        comment TEXT,
        saved_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, stage)
      ) STRICT;
    `);
    if (version === 2) db.exec(`
      INSERT INTO feedback (account_id, stage, choice, saved_at)
        SELECT account_id, stage, choice, saved_at FROM feedback_v2;
      DROP TABLE feedback_v2;
    `);
    write(`UPDATE invites SET closed_at=? WHERE closed_at IS NULL AND order_id IN
      (SELECT order_id FROM viewers WHERE slot='child')`, now());
    db.exec("PRAGMA user_version=4");
  });

  if (externalPayments) db.exec(`
    CREATE TABLE IF NOT EXISTS paykeeper_invoices (
      ref TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), client TEXT NOT NULL,
      created_at INTEGER NOT NULL, checked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      invoice TEXT UNIQUE, url TEXT, state TEXT NOT NULL CHECK(state IN ('creating','open','expired','paid'))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS paykeeper_open_order ON paykeeper_invoices(order_id) WHERE state IN ('creating','open');
    CREATE TABLE IF NOT EXISTS paykeeper_notifications (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), payment_id TEXT NOT NULL REFERENCES payments(id),
      invoice_ref TEXT NOT NULL REFERENCES paykeeper_invoices(ref),
      account_id TEXT NOT NULL, delivered_at INTEGER
    ) STRICT;
  `);

  const invoiceQuery = `SELECT i.*, o.owner_id, o.amount, o.currency, o.status AS order_status, a.id AS attempt_id
    FROM paykeeper_invoices i JOIN orders o ON o.id=i.order_id JOIN attempts a ON a.order_id=o.id`;

  function isActive(order) {
    return order.status === "paid" && (order.access_expires_at === null || order.access_expires_at > now());
  }

  function ownerOrder(owner, id) {
    const order = read("SELECT * FROM orders WHERE id=? AND owner_id=?", id, owner);
    if (!order) throw new AppError(404, "Заказ не найден.");
    return order;
  }

  function paidOrder(owner) {
    const order = read("SELECT * FROM orders WHERE owner_id=? AND course_id='demo'", owner);
    if (!order || !isActive(order)) throw new AppError(403, "Нужен оплаченный заказ.");
    return order;
  }

  function activeViewer(account) {
    return read(
      "SELECT v.*, o.status, o.access_expires_at FROM viewers v JOIN orders o ON o.id=v.order_id WHERE v.account_id=? AND o.status='paid' AND (o.access_expires_at IS NULL OR o.access_expires_at>?)",
      account, now(),
    );
  }

  function viewerFor(account) {
    const row = activeViewer(account);
    if (!row) throw new AppError(403, "У этого профиля пока нет доступа к курсу.");
    return row;
  }

  function courseFor(account) {
    const viewer = viewerFor(account);
    const finished = new Set(list("SELECT lesson_id FROM progress WHERE viewer_id=?", viewer.id).map(({ lesson_id }) => lesson_id));
    const chapters = catalog.map((lesson, index) => ({
      ...lesson,
      completed: finished.has(lesson.id),
      available: !sequential || index === 0 || finished.has(catalog[index - 1].id),
    }));
    return {
      viewer,
      chapters,
      resume: chapters.find((lesson) => lesson.id === viewer.last_lesson && lesson.available && !lesson.completed)
        ?? chapters.find((lesson) => lesson.available && !lesson.completed),
      completed: chapters.every((lesson) => lesson.completed),
    };
  }

  function lessonFor(account, lessonId) {
    const course = courseFor(account);
    const lesson = course.chapters.find((chapter) => chapter.id === lessonId);
    if (!lesson) throw new AppError(404, "Урок не найден.");
    if (!lesson.available) throw new AppError(403, "Сначала отметьте предыдущий урок пройденным.");
    return { course, lesson };
  }

  function childFor(orderId) {
    return read("SELECT account_id FROM viewers WHERE order_id=? AND slot='child'", orderId);
  }

  function requireFreeChildSlot(orderId) {
    if (childFor(orderId)) throw new AppError(409, "Аккаунт ребёнка уже привязан к этому заказу.");
  }

  function confirmChild(order, request) {
    const child = childFor(order.id);
    if (request.accepted_request_id === request.id && child?.account_id === request.account_id) return;
    if (child) throw new AppError(409, "Аккаунт ребёнка уже привязан к этому заказу.");
    if (request.rejected_at !== null) throw new AppError(409, "Эта заявка уже отклонена.");
    if (request.closed_at !== null || request.expires_at <= now()) {
      throw new AppError(410, "Приглашение истекло или было использовано.");
    }
    const current = singleEnrollment && activeViewer(request.account_id);
    if (current && current.order_id !== order.id) {
      throw new AppError(409, "У этого аккаунта уже есть доступ по другому заказу.");
    }
    if (externalPayments && read(`SELECT 1 FROM paykeeper_invoices i JOIN orders o ON o.id=i.order_id
      WHERE o.owner_id=? AND o.status='pending' AND i.state IN ('creating','open')`, request.account_id)) {
      throw new AppError(409, "У этого аккаунта есть незавершённый счёт. Сначала проверьте его оплату.");
    }
    write(
      "INSERT INTO viewers (id, order_id, slot, account_id) VALUES (?, ?, 'child', ?)",
      randomUUID(), order.id, request.account_id,
    );
    write("UPDATE invites SET closed_at=?, accepted_request_id=? WHERE id=?", now(), request.id, request.invite_id);
  }

  return {
    close: () => db.close(),
    ready: () => read("SELECT 1 AS ok").ok === 1,
    session(account) {
      const value = token();
      write("INSERT INTO sessions VALUES (?, ?, ?)", hash(value), account, now() + 24 * hour);
      return value;
    },
    account(session) {
      if (!session) return undefined;
      return read("SELECT account_id FROM sessions WHERE token_hash=? AND expires_at>?", hash(session), now())?.account_id;
    },
    signOut(session) {
      if (session) write("DELETE FROM sessions WHERE token_hash=?", hash(session));
    },
    orderFor(owner) {
      return read("SELECT * FROM orders WHERE owner_id=? AND course_id='demo'", owner);
    },
    checkout(owner) {
      return transaction(() => {
        if (singleEnrollment && activeViewer(owner)?.slot === "child") {
          throw new AppError(409, "Курс уже открыт для этого аккаунта по семейному приглашению.");
        }
        const current = read("SELECT * FROM orders WHERE owner_id=? AND course_id='demo'", owner);
        if (current) return current;
        const id = randomUUID();
        write("INSERT INTO orders (id, owner_id, course_id, amount, currency, status) VALUES (?, ?, 'demo', ?, 'RUB', 'pending')", id, owner, price);
        write("INSERT INTO attempts VALUES (?, ?, 'pending')", randomUUID(), id);
        return ownerOrder(owner, id);
      });
    },
    ownerOrder,
    paymentAttempt(owner, orderId) {
      ownerOrder(owner, orderId);
      return read("SELECT * FROM attempts WHERE order_id=?", orderId);
    },
    applyPayment({ paymentId, attemptId, amount, currency, providerRef }) {
      if (typeof paymentId !== "string" || !paymentId) throw new AppError(400, "Платёж без идентификатора.");
      return transaction(() => {
        const order = read("SELECT o.* FROM orders o JOIN attempts a ON a.order_id=o.id WHERE a.id=?", attemptId);
        if (!order || order.amount !== amount || order.currency !== currency) {
          throw new AppError(409, "Платёж не совпадает с заказом.");
        }
        if (externalPayments && (!providerRef || !read("SELECT 1 FROM paykeeper_invoices WHERE ref=? AND order_id=? AND invoice IS NOT NULL", providerRef, order.id))) {
          throw new AppError(409, "Нужен подтверждённый счёт PayKeeper.");
        }
        const existing = read("SELECT * FROM payments WHERE id=?", paymentId);
        if (existing) {
          if (existing.attempt_id !== attemptId) throw new AppError(409, "Платёж уже связан с другой попыткой.");
          return order.status;
        }
        if (order.status === "pending" && singleEnrollment && activeViewer(order.owner_id)?.slot === "child") {
          throw new AppError(409, "Курс уже открыт для этого аккаунта по семейному приглашению.");
        }
        write("INSERT INTO payments VALUES (?, ?, ?, ?, ?)", paymentId, attemptId, amount, currency, now());
        if (externalPayments) {
          write("UPDATE paykeeper_invoices SET state='paid' WHERE ref=?", providerRef);
        }
        if (order.status !== "pending") return order.status;
        write("UPDATE orders SET status='paid', paid_at=? WHERE id=?", now(), order.id);
        write("UPDATE attempts SET status='paid' WHERE id=?", attemptId);
        write("INSERT INTO viewers (id, order_id, slot, account_id) VALUES (?, ?, 'adult', ?)", randomUUID(), order.id, order.owner_id);
        if (externalPayments) write("INSERT INTO paykeeper_notifications (order_id,payment_id,invoice_ref,account_id) VALUES (?,?,?,?)",
          order.id, paymentId, providerRef, order.owner_id);
        return "paid";
      });
    },
    reserveInvoice(owner, orderId, expiresAt) {
      return transaction(() => {
        const order = ownerOrder(owner, orderId);
        if (order.status !== "pending") return {};
        const existing = read(invoiceQuery + " WHERE i.order_id=? AND i.state IN ('creating','open')", orderId);
        if (existing) return { invoice: existing, created: false };
        const ref = "pk" + randomUUID().replaceAll("-", "");
        const client = "c" + order.id.replaceAll("-", "");
        write(`INSERT INTO paykeeper_invoices (ref,order_id,client,created_at,checked_at,expires_at,state)
          VALUES (?,?,?,?,?,?,'creating')`, ref, orderId, client, now(), now(), expiresAt);
        return { invoice: read(invoiceQuery + " WHERE i.ref=?", ref), created: true };
      });
    },
    invoiceFor(orderId) {
      return read(invoiceQuery + " WHERE i.order_id=? ORDER BY i.rowid DESC LIMIT 1", orderId);
    },
    invoiceByRef(ref) {
      return read(invoiceQuery + " WHERE i.ref=?", ref);
    },
    saveInvoice(ref, id, url) {
      write("UPDATE paykeeper_invoices SET invoice=?, url=?, state='open' WHERE ref=? AND state='creating'", id, url, ref);
      return read(invoiceQuery + " WHERE i.ref=?", ref);
    },
    checkInvoice(ref, expired = false) {
      if (expired) write("UPDATE paykeeper_invoices SET state='expired' WHERE ref=? AND state='open'", ref);
      write("UPDATE paykeeper_invoices SET checked_at=? WHERE ref=?", now(), ref);
    },
    invoicesToCheck(before, paidBefore) {
      return list(invoiceQuery + ` LEFT JOIN paykeeper_notifications n ON n.invoice_ref=i.ref
        WHERE (i.state IN ('creating','open') AND o.status='pending' AND i.checked_at<=?)
          OR (n.order_id IS NOT NULL AND o.status='paid' AND i.checked_at<=?) ORDER BY i.checked_at LIMIT 10`, before, paidBefore);
    },
    paymentToCheck(orderId) {
      return read("SELECT payment_id, invoice_ref FROM paykeeper_notifications WHERE order_id=?", orderId);
    },
    pendingNotifications() {
      return list(`SELECT n.order_id, n.account_id FROM paykeeper_notifications n JOIN orders o ON o.id=n.order_id
        WHERE n.delivered_at IS NULL AND o.status='paid' ORDER BY o.paid_at LIMIT 5`);
    },
    acknowledgeNotification(orderId) {
      write("UPDATE paykeeper_notifications SET delivered_at=? WHERE order_id=? AND delivered_at IS NULL", now(), orderId);
    },
    refund(owner, orderId) {
      return transaction(() => {
        const order = ownerOrder(owner, orderId);
        if (order.status === "refunded") return;
        if (order.status !== "paid") throw new AppError(409, "Возврат возможен после оплаты.");
        write("UPDATE orders SET status='refunded' WHERE id=?", orderId);
        write("UPDATE attempts SET status='refunded' WHERE order_id=?", orderId);
        write("UPDATE invites SET closed_at=? WHERE order_id=? AND closed_at IS NULL", now(), orderId);
      });
    },
    family(owner) {
      const order = paidOrder(owner);
      const child = childFor(order.id);
      const requests = list(
        `SELECT r.id, r.account_id FROM invite_requests r JOIN invites i ON i.id=r.invite_id
         WHERE i.order_id=? AND i.closed_at IS NULL AND i.expires_at>? AND r.rejected_at IS NULL`,
        order.id, now(),
      );
      const active = read("SELECT 1 FROM invites WHERE order_id=? AND closed_at IS NULL AND expires_at>?", order.id, now());
      return { child, requests, hasInvite: Boolean(active) };
    },
    createInvite(owner) {
      return transaction(() => {
        const order = paidOrder(owner);
        requireFreeChildSlot(order.id);
        write("UPDATE invites SET closed_at=? WHERE order_id=? AND closed_at IS NULL", now(), order.id);
        const value = token();
        write("INSERT INTO invites (id, order_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", randomUUID(), order.id, hash(value), now() + hour);
        return value;
      });
    },
    revokeInvite(owner) {
      const order = paidOrder(owner);
      write("UPDATE invites SET closed_at=? WHERE order_id=? AND closed_at IS NULL", now(), order.id);
    },
    requestInvite(account, value) {
      if (typeof value !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(value)) throw new AppError(400, "Некорректная ссылка приглашения.");
      return transaction(() => {
        const invite = read(
          "SELECT i.*, o.owner_id, o.status, o.access_expires_at FROM invites i JOIN orders o ON o.id=i.order_id WHERE i.token_hash=? AND i.closed_at IS NULL AND i.expires_at>?",
          hash(value), now(),
        );
        if (!invite || !isActive(invite)) throw new AppError(410, "Приглашение истекло или было использовано. Уточните статус доступа у родителя.");
        requireFreeChildSlot(invite.order_id);
        if (invite.owner_id === account) throw new AppError(409, "Откройте приглашение с профиля ребёнка.");
        const viewer = singleEnrollment && activeViewer(account);
        if (viewer && viewer.order_id !== invite.order_id) {
          throw new AppError(409, "У этого аккаунта уже есть доступ по другому заказу.");
        }
        const existing = read("SELECT code, rejected_at FROM invite_requests WHERE invite_id=? AND account_id=?", invite.id, account);
        if (existing && existing.rejected_at !== null) throw new AppError(409, "Родитель отклонил заявку. Если это ошибка, попросите прислать новую ссылку.");
        if (existing) return existing.code;
        let code;
        do {
          code = String(randomInt(100000, 1000000));
        } while (read(`SELECT 1 FROM invite_requests r JOIN invites i ON i.id=r.invite_id
          WHERE i.order_id=? AND r.code=?`, invite.order_id, code));
        write("INSERT INTO invite_requests (id, invite_id, account_id, code) VALUES (?, ?, ?, ?)", randomUUID(), invite.id, account, code);
        return code;
      });
    },
    confirmInvite(owner, requestId, code) {
      return transaction(() => {
        const order = paidOrder(owner);
        const request = read(
          "SELECT r.*, i.closed_at, i.expires_at, i.accepted_request_id FROM invite_requests r JOIN invites i ON i.id=r.invite_id WHERE r.id=? AND i.order_id=?",
          requestId, order.id,
        );
        if (!request || request.code !== code) throw new AppError(409, "Код сверки не совпадает.");
        confirmChild(order, request);
      });
    },
    confirmInviteByCode(owner, code) {
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw new AppError(400, "Нужен код из шести цифр.");
      return transaction(() => {
        const order = paidOrder(owner);
        const child = childFor(order.id);
        const request = read(
          `SELECT r.*, i.closed_at, i.expires_at, i.accepted_request_id
           FROM invite_requests r JOIN invites i ON i.id=r.invite_id
           WHERE i.order_id=? AND r.code=? AND
             ((i.closed_at IS NULL AND i.expires_at>?) OR (r.id=i.accepted_request_id AND r.account_id=?))
           ORDER BY i.closed_at IS NOT NULL LIMIT 1`,
          order.id, code, now(), child?.account_id ?? null,
        );
        if (!request) {
          if (child) throw new AppError(409, "Аккаунт ребёнка уже привязан к этому заказу.");
          throw new AppError(409, "Код не найден. Проверьте код ребёнка и срок приглашения.");
        }
        confirmChild(order, request);
      });
    },
    rejectInviteByCode(owner, code) {
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw new AppError(400, "Нужен код из шести цифр.");
      return transaction(() => {
        const order = paidOrder(owner);
        const request = read(`SELECT r.id, r.rejected_at FROM invite_requests r JOIN invites i ON i.id=r.invite_id
          WHERE i.order_id=? AND r.code=? AND i.closed_at IS NULL AND i.expires_at>?`, order.id, code, now());
        if (!request) throw new AppError(409, "Код не найден среди заявок по текущей ссылке.");
        if (request.rejected_at === null) write("UPDATE invite_requests SET rejected_at=? WHERE id=?", now(), request.id);
      });
    },
    inviteRequestStatus(account) {
      const requests = list(`SELECT r.id, r.code, r.rejected_at, i.accepted_request_id, i.closed_at, i.expires_at,
        o.status, o.access_expires_at, EXISTS (SELECT 1 FROM viewers v WHERE v.order_id=o.id AND v.slot='child') AS slot_taken
        FROM invite_requests r JOIN invites i ON i.id=r.invite_id
        JOIN orders o ON o.id=i.order_id WHERE r.account_id=? ORDER BY r.rowid DESC`, account);
      const pending = requests.find((request) => request.rejected_at === null && request.closed_at === null && request.expires_at > now() && isActive(request));
      if (pending) return { state: "pending", code: pending.code };
      const latest = requests[0];
      if (!latest) return;
      if (latest.rejected_at !== null) return { state: "rejected" };
      if (latest.accepted_request_id === latest.id) return { state: "access-closed" };
      return { state: latest.slot_taken && isActive(latest) ? "slot-taken" : "invite-closed" };
    },
    saveFeedback(account, stage, choice) {
      write(`INSERT INTO feedback (account_id, stage, choice, saved_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, stage) DO UPDATE SET choice=excluded.choice, saved_at=excluded.saved_at`,
      account, stage, choice, now());
    },
    savePurchaseComment(account, comment) {
      write(`INSERT INTO feedback (account_id, stage, choice, comment, saved_at) VALUES (?, 'decline', 'other', ?, ?)
        ON CONFLICT(account_id, stage) DO UPDATE SET comment=excluded.comment, saved_at=excluded.saved_at`, account, comment, now());
    },
    activeViewer,
    courseFor,
    lessonFor,
    visit(account, lessonId) {
      const data = lessonFor(account, lessonId);
      write("UPDATE viewers SET last_lesson=? WHERE id=?", lessonId, data.course.viewer.id);
      return data;
    },
    complete(account, lessonId) {
      return transaction(() => {
        const { course } = lessonFor(account, lessonId);
        const result = write("INSERT OR IGNORE INTO progress VALUES (?, ?, ?)", course.viewer.id, lessonId, now());
        if (result.changes === 0) return;
        const next = course.chapters[course.chapters.findIndex((lesson) => lesson.id === lessonId) + 1];
        if (next) write("UPDATE viewers SET last_lesson=? WHERE id=?", next.id, course.viewer.id);
      });
    },
  };
}
