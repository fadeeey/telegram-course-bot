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

test('learning invoice marks token acquisition failure as safe to retry before POST', async () => {
  const { paykeeperLearningSandboxClient } = await import('../src/paykeeper.mjs');
  const calls = [];
  const client = paykeeperLearningSandboxClient({ terminal: 'https://sandbox.example', login: 'x', password: 'y' }, async (url) => { calls.push(url.pathname); throw Error('offline'); });
  await assert.rejects(client.createInvoice({ amount: 1000, ref: 'ref', client: 'client', expires_at: 1700000000000 }), e => e.createNotSent === true);
  assert.deepEqual(calls, ['/info/settings/token/']);
});

test('optional confirmed fiscal profile sends documented PKC cart and optional receipt contact', async () => {
  const { paykeeperLearningSandboxClient } = await import('../src/paykeeper.mjs');
  const requests = [];
  const client = paykeeperLearningSandboxClient({ terminal: 'https://sandbox.example', login: 'x', password: 'y', fiscalProfile: 'service_full_no_vat' }, async (url, opts) => {
    requests.push({ url, opts }); return { ok: true, json: async () => url.pathname.includes('token') ? { token: 't' } : { invoice_id: '123' } };
  });
  const result = await client.createInvoice({ amount: 12345, ref: 'KURS-ref', client: 'c', expires_at: 1700000000000, email: 'buyer@example.test' });
  const fields = requests[1].opts.body;
  assert.equal(fields.get('client_email'), 'buyer@example.test');
  assert.match(fields.get('service_name'), /^;PKC\|\[/);
  const cart = JSON.parse(fields.get('service_name').slice(5, -1));
  assert.deepEqual(cart, [{ name: 'Психология в горных лыжах', price: 123.45, quantity: 1, sum: 123.45, tax: 'none', item_type: 'service', payment_type: 'full' }]);
  assert.equal(result.url, 'https://sandbox.example/bill/123');
});

test('receipt requires exact payment, successful sale and validated key from authenticated byid', async () => {
  const { paykeeperLearningSandboxClient } = await import('../src/paykeeper.mjs');
  let detail = { id: '77', payment_id: '55', type: 'sale', status: 'success', sum_cashless: '10.00', fop_receipt_key: 'Abc_123' };
  const client = paykeeperLearningSandboxClient({ terminal: 'https://sandbox.example', login: 'x', password: 'y' }, async url => ({ ok: true, json: async () => url.pathname.endsWith('/bydate/') ? { receipts: [detail] } : detail }));
  assert.equal(await client.receipt({ paymentId: '55', amount: 1000, createdAt: 1700000000000, now: 1700000000000 }), 'https://sandbox.example/receipt/Abc_123/?rc_id=77');
  for (const changes of [{ payment_id: '56' }, { type: 'refund' }, { status: 'created' }, { fop_receipt_key: '../evil' }, { sum_cashless: '9.00' }]) {
    detail = { ...detail, payment_id: '55', type: 'sale', status: 'success', sum_cashless: '10.00', fop_receipt_key: 'Abc_123', ...changes };
    assert.equal(await client.receipt({ paymentId: '55', amount: 1000, createdAt: 1700000000000, now: 1700000000000 }), undefined);
  }
});


test('merchant wall-clock parsing rejects invalid and ambiguous timestamps', async () => {
  const { providerInstant } = await import('../src/paykeeper.mjs');
  assert.equal(providerInstant('2026-12-12 15:00:00', 'Europe/Moscow'), Date.parse('2026-12-12T12:00:00Z'));
  assert.equal(providerInstant('2026-10-25 02:30:00', 'Europe/Berlin'), undefined);
  assert.equal(providerInstant('2026-02-30 12:00:00', 'Europe/Moscow'), undefined);
});

test('HTTP 200 provider failure is sanitized', async () => {
  const { paykeeperLearningSandboxClient } = await import('../src/paykeeper.mjs');
  const client = paykeeperLearningSandboxClient({ terminal: 'https://sandbox.example', login: 'x', password: 'y' }, async () => ({ ok: true, json: async () => ({ result: 'fail', msg: 'sensitive detail' }) }));
  await assert.rejects(client.payment('55'), error => error.status === 503 && !error.message.includes('sensitive'));
});


test('provider capture is within the exact issued invoice window in the merchant zone', async () => {
  const { paykeeperLearningSandboxClient } = await import('../src/paykeeper.mjs');
  const client = paykeeperLearningSandboxClient({ terminal: 'https://sandbox.example', login: 'x', password: 'y', timeZone: 'Europe/Moscow' });
  const invoice = { created_at: Date.parse('2026-12-12T12:00:00Z'), expires_at: Date.parse('2026-12-12T12:30:00Z') };
  const snapshot = { created_datetime: '2026-12-12 15:00:01', expiry_datetime: '2026-12-12 15:30:00' };
  assert.equal(client.timelyPayment({ obtain_datetime: '2026-12-12 15:29:59' }, invoice, snapshot), true);
  assert.equal(client.timelyPayment({ obtain_datetime: '2026-12-12 15:30:00' }, invoice, snapshot), false);
  assert.equal(client.timelyPayment({ obtain_datetime: '2026-12-12 15:29:59' }, invoice, { ...snapshot, expiry_datetime: '2026-12-12 15:31:00' }), false);
});
