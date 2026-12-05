import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { acceptPaykeeperNotice } from "../src/paykeeper.mjs";
import { openStore } from "../src/store.mjs";

const secret = "fixture-only";
const fixture = {
  id: "203100000000001", sum: "1000.00", clientid: "client_test", orderid: "attempt_test", invoice_id: "invoice_test", ps_id: "123",
};

function providerNotice(changes = {}) {
  const data = { ...fixture, ...changes };
  const signed = [data.id, Number(data.sum).toFixed(2), data.clientid, data.orderid, secret].join("");
  return new URLSearchParams({ ...data, key: createHash("md5").update(signed).digest("hex") });
}

test("заглушка PayKeeper подтверждает платёж один раз и сохраняет возврат при повторе", async (t) => {
  const store = openStore(":memory:");
  t.after(() => store.close());
  const owner = "tg:42";
  const order = store.checkout(owner);
  const attempt = store.paymentAttempt(owner, order.id);
  const expected = { id: attempt.id, amount: order.amount, currency: "RUB", client: fixture.clientid, invoice: fixture.invoice_id };
  const config = {
    secret, currency: "RUB", applyPayment: store.applyPayment,
    findAttempt: (reference) => reference === fixture.orderid ? expected : undefined,
  };
  const form = providerNotice({ sum: "1000" });
  assert.equal(form.get("key"), "48c5e1088416e4c182a973d1245ae374");
  assert.equal(await acceptPaykeeperNotice(form, config), "OK babf8c67d803b775e4cd46257f0f4a8f");
  assert.equal(store.orderFor(owner).status, "paid");
  const viewer = store.activeViewer(owner).id;
  assert.equal(await acceptPaykeeperNotice(form, config), "OK babf8c67d803b775e4cd46257f0f4a8f");
  assert.equal(store.activeViewer(owner).id, viewer);
  store.refund(owner, order.id);
  assert.match(await acceptPaykeeperNotice(form, config), /^OK /);
  assert.equal(store.orderFor(owner).status, "refunded");
  assert.equal(store.activeViewer(owner), undefined);
});

test("заглушка PayKeeper отличает неверные подпись, сумму, плательщика и счёт от принятого платежа", async () => {
  const config = {
    secret, currency: "RUB", applyPayment: () => assert.fail("Нельзя открывать доступ"),
    findAttempt: (reference) => reference === fixture.orderid
      ? { id: "internal", amount: 100000, currency: "RUB", client: fixture.clientid, invoice: fixture.invoice_id }
      : undefined,
  };
  const invalidKey = providerNotice();
  invalidKey.set("key", "00000000000000000000000000000000");
  await assert.rejects(acceptPaykeeperNotice(invalidKey, config), { status: 403 });
  for (const fields of [{ sum: "999.99" }, { clientid: "other_client" }, { orderid: "other_order" },
    { invoice_id: "other_invoice" }, { batch_date: "2031-01-01" }]) {
    await assert.rejects(acceptPaykeeperNotice(providerNotice(fields), config), { status: 409 });
  }
  await assert.rejects(acceptPaykeeperNotice(providerNotice(), { ...config, currency: "USD" }), { status: 409 });
  const duplicateField = providerNotice();
  duplicateField.append("sum", fixture.sum);
  await assert.rejects(acceptPaykeeperNotice(duplicateField, config), { status: 400 });
  await assert.rejects(acceptPaykeeperNotice(providerNotice(), { ...config, applyPayment: async () => { throw new Error("write failed"); } }), /write failed/);
});
