import test from 'node:test';
import assert from 'node:assert/strict';
import { startBetaProxyDiagnostic, smokeBetaProxyDiagnostic } from '../tools/beta-proxy-diagnostic.mjs';

const options = { staging: '1', httpsOrigin: 'https://staging.example.test' };
test('requires explicit staging and a clean HTTPS origin before listening', async () => {
  await assert.rejects(startBetaProxyDiagnostic({ ...options, staging: undefined }), /STAGING/);
  await assert.rejects(startBetaProxyDiagnostic({ ...options, environment: 'production' }), /Production/);
  for (const httpsOrigin of ['http://example.test', 'https://user:pass@example.test', 'https://example.test/path', 'https://example.test/?x=1', 'invalid']) await assert.rejects(startBetaProxyDiagnostic({ ...options, httpsOrigin }), /HTTPS origin/);
});
test('synthetic route stays local until a visible external redirect', async t => {
  const service = await startBetaProxyDiagnostic(options); t.after(() => service.close());
  assert.match(service.localUrl, /^http:\/\/127\.0\.0\.1:/); assert.equal(service.publicUrl, 'https://staging.example.test/beta-proxy/bill/');
  const bill = await fetch(service.localUrl, { redirect: 'manual' }); assert.equal(bill.status, 302); assert.equal(bill.headers.get('location'), '/beta-proxy/form/');
  const page = await fetch(service.localUrl); const html = await page.text(); assert.match(html, /Синтетическая диагностика/); assert.doesNotMatch(html, /<(form|input)\b/i);
  const css = await fetch(new URL('/beta-proxy/style.css', service.localUrl)); assert.match(css.headers.get('content-type'), /text\/css/);
  const hop = await fetch(new URL('/beta-proxy/redirect/', service.localUrl), { redirect: 'manual' }); assert.equal(hop.status, 302); assert.equal(hop.headers.get('location'), 'https://bank-fixture.invalid/auth');
  const head = await fetch(service.localUrl, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(await head.text(), '');
});
test('rejects credentials, writes, arbitrary paths and query parameters', async t => {
  const service = await startBetaProxyDiagnostic(options); t.after(() => service.close());
  for (const headers of [{ authorization: 'Bearer fixture' }, { cookie: 'fixture=1' }, { 'proxy-authorization': 'Basic fixture' }]) assert.equal((await fetch(service.localUrl, { headers, redirect: 'manual' })).status, 400);
  assert.equal((await fetch(service.localUrl, { method: 'POST' })).status, 405);
  for (const path of ['/beta-proxy/bill/?target=https://outside.invalid', '/outside', '/beta-proxy/%2e%2e/outside']) assert.equal((await fetch(new URL(path, service.localUrl), { redirect: 'manual' })).status, 404);
});

test('smoke returns passing synthetic-only checks without following the external hop', async t => {
  const service = await startBetaProxyDiagnostic(options); t.after(() => service.close());
  const checks = await smokeBetaProxyDiagnostic(service); assert.equal(Object.keys(checks).length, 8); assert.ok(Object.values(checks).every(Boolean));
});
