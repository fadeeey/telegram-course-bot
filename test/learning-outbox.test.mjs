import test from "node:test";
import assert from "node:assert/strict";
import { openLearningStore } from "../src/learning/store.mjs";
import { createOutbox } from "../src/learning/outbox.mjs";

test("очередь повторяет 429, помечает заблокированный чат и сохраняет неопределённую отправку", async (t) => {
  let time = 1_800_000_000_000;
  const store = openLearningStore(":memory:", { secret: "fixture", now: () => time });
  t.after(() => store.close());
  const outbox = createOutbox(store);
  const prepare = (job) => ({ text: job.key });
  const job = (key, recipient) => ({ key, recipient, kind: "training", expiresAt: time + 1_000_000 });
  const status = (key) => store.one("SELECT status FROM outbox WHERE key=?", key).status;
  outbox.enqueue(job("a", 1));
  outbox.enqueue(job("a", 1));
  outbox.enqueue(job("b", 2));
  outbox.enqueue(job("c", 3));
  const sent = [];
  let rejectOnce = true;
  const request = async (_method, fields) => {
    if (fields.chat_id === 1 && rejectOnce) {
      rejectOnce = false;
      throw Object.assign(new Error("fixture"), { status: 429, retryAfter: 2 });
    }
    if (fields.chat_id === 2) throw Object.assign(new Error("fixture"), { status: 403 });
    if (fields.chat_id === 3) throw Object.assign(new Error("fixture"), { status: 0 });
    sent.push(fields.chat_id);
    return { message_id: 4 };
  };
  await outbox.tick(request, prepare);
  assert.equal(status("a"), "pending");
  time += 2000;
  await outbox.tick(request, prepare);
  assert.deepEqual(sent, [1]);
  assert.equal(status("b"), "undeliverable");
  assert.equal(status("c"), "uncertain");
  assert.equal(outbox.blocked(2), true);
  outbox.enqueue(job("d", 4));
  assert.equal(outbox.claim().key, "d");
  time += 121_000;
  await outbox.tick(request, prepare);
  assert.equal(status("d"), "uncertain");
});
