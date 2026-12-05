import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppError } from "./store.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const minutes = (count) => count * 60000;

export function internalAuthorization(header, key) {
  const actual = Buffer.from(typeof header === "string" ? header : "");
  const expected = Buffer.from("Bearer " + key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function openIdentity(file, { now = Date.now } = {}) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL UNIQUE, email TEXT UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS identity_codes (
      kind TEXT NOT NULL, subject TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
      email TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (kind, subject)
    ) STRICT;
  `);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const write = (sql, ...args) => db.prepare(sql).run(...args);

  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = action();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function profile(id) {
    if (!id) return undefined;
    return get("SELECT id, email FROM profiles WHERE id=?", id);
  }

  function emailAddress(value) {
    const address = value?.trim().toLowerCase();
    if (!address || address.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)) {
      throw new AppError(400, "Проверьте адрес электронной почты.");
    }
    return address;
  }

  function issue(kind, subject, email, lifetime) {
    return transaction(() => {
      const when = now();
      write("DELETE FROM identity_codes WHERE expires_at<=?", when);
      if (kind !== "telegram") {
        const previous = get("SELECT created_at FROM identity_codes WHERE kind=? AND subject=?", kind, subject);
        if (previous && previous.created_at + 30000 > when) throw new AppError(429, "Повторите через полминуты.");
      }
      const code = randomBytes(24).toString("base64url");
      const digest = hash(code);
      write(`INSERT INTO identity_codes VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (kind, subject) DO UPDATE SET
          digest=excluded.digest, email=excluded.email, created_at=excluded.created_at, expires_at=excluded.expires_at`,
      kind, subject, digest, email, when, when + lifetime);
      return { code, digest };
    });
  }

  function proof(kind, value) {
    const code = value?.trim();
    const row = code && /^[A-Za-z0-9_-]{32}$/.test(code)
      ? get("SELECT * FROM identity_codes WHERE kind=? AND digest=? AND expires_at>?", kind, hash(code), now())
      : undefined;
    if (!row) throw new AppError(400, "Код неверный, истёк или уже использован.");
    return row;
  }

  function consume(digest) {
    write("DELETE FROM identity_codes WHERE digest=?", digest);
  }

  return {
    close: () => db.close(),
    profile,
    issueTelegram(id) {
      if (typeof id !== "string" || !/^[1-9][0-9]{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) {
        throw new AppError(400, "Неверный идентификатор Telegram.");
      }
      return issue("telegram", id, null, minutes(5)).code;
    },
    redeemTelegram(code) {
      return transaction(() => {
        const row = proof("telegram", code);
        write("INSERT INTO profiles (id, telegram_id) VALUES (?, ?) ON CONFLICT DO NOTHING", randomUUID(), row.subject);
        const result = get("SELECT id FROM profiles WHERE telegram_id=?", row.subject);
        consume(row.digest);
        return result.id;
      });
    },
    requestVerification(id, value) {
      const current = profile(id);
      if (!current) throw new AppError(401, "Откройте веб-профиль.");
      if (current.email) throw new AppError(409, "Почта уже подтверждена.");
      const email = emailAddress(value);
      return { ...issue("verify", id, email, minutes(10)), email };
    },
    verifyEmail(id, code) {
      return transaction(() => {
        const row = proof("verify", code);
        const current = profile(id);
        if (!current || row.subject !== id) throw new AppError(400, "Код выдан другому профилю.");
        const other = get("SELECT id FROM profiles WHERE email=? AND id<>?", row.email, id);
        if (other || current.email) throw new AppError(409, "Этот адрес нельзя привязать к профилю.");
        write("UPDATE profiles SET email=? WHERE id=?", row.email, id);
        consume(row.digest);
      });
    },
    requestEmailLogin(value) {
      const email = emailAddress(value);
      const match = get("SELECT id FROM profiles WHERE email=?", email);
      if (!match) return undefined;
      return { ...issue("login", match.id, email, minutes(10)), email };
    },
    redeemEmailLogin(code) {
      return transaction(() => {
        const row = proof("login", code);
        if (profile(row.subject)?.email !== row.email) throw new AppError(400, "Код больше не действует.");
        consume(row.digest);
        return row.subject;
      });
    },
    cancel: consume,
  };
}

export function mailpitDelivery(url, request = fetch) {
  return async ({ email, subject, code }) => {
    try {
      const response = await request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          From: { Email: "course@example.test", Name: "Смелее к старту" },
          To: [{ Email: email }],
          Subject: subject,
          Text: "Код: " + code + "\n\nКод действует 10 минут.",
        }),
        signal: AbortSignal.timeout(6000),
        redirect: "error",
      });
      if (response.ok) return;
    } catch {
      // Ответ не содержит деталей сетевого запроса или адреса получателя.
    }
    throw new AppError(503, "Тестовая почта сейчас недоступна. Попробуйте ещё раз.");
  };
}
