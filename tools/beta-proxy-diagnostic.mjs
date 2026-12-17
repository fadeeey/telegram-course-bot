import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

// Only these synthetic resources are reachable. There is no configurable upstream.
const paths = new Set(['/beta-proxy/bill/', '/beta-proxy/form/', '/beta-proxy/style.css', '/beta-proxy/redirect/']);
const external = 'https://bank-fixture.invalid/auth';

function fixture(req, res) {
  switch (req.url) {
    case '/beta-proxy/bill/': return res.writeHead(302, { location: '/beta-proxy/form/' }).end();
    case '/beta-proxy/form/': return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html lang="ru"><meta charset="utf-8"><link rel="stylesheet" href="/beta-proxy/style.css"><title>Диагностика маршрута</title><h1>Проверка маршрута</h1><p>Переход покажет, где заканчивается соединение через этот сайт. Платёжные данные здесь не вводятся.</p><a href="/beta-proxy/redirect/">Показать внешний переход</a></html>');
    case '/beta-proxy/style.css': return res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }).end('body { font: 1rem system-ui; margin: 2rem; }');
    case '/beta-proxy/redirect/': return res.writeHead(302, { location: external }).end();
    default: return res.writeHead(404).end();
  }
}
async function listen(handler, port = 0) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
function validateOrigin(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('BETA_PROXY_HTTPS_ORIGIN must be an HTTPS origin'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('BETA_PROXY_HTTPS_ORIGIN must be an HTTPS origin');
  return parsed.origin;
}
export async function startBetaProxyDiagnostic({ staging, httpsOrigin, port = 0, environment = process.env.NODE_ENV } = {}) {
  if (environment === 'production') throw new Error('Production is prohibited');
  if (staging !== '1') throw new Error('BETA_PROXY_STAGING=1 is required');
  const publicOrigin = validateOrigin(httpsOrigin);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  const upstream = await listen(fixture);
  let proxy;
  try {
    proxy = await listen(async (req, res) => {
      const security = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
      if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { ...security, allow: 'GET, HEAD' }).end();
      if (req.headers.authorization || req.headers.cookie || req.headers['proxy-authorization']) return res.writeHead(400, security).end();
      if (!paths.has(req.url)) return res.writeHead(404, security).end();
      try {
        const result = await fetch(upstream.origin + req.url, { method: req.method, redirect: 'manual', signal: AbortSignal.timeout(3000) });
        const headers = { ...security }, location = result.headers.get('location'), type = result.headers.get('content-type');
        if (type) headers['content-type'] = type;
        if (location) {
          const destination = new URL(location, upstream.origin);
          if (destination.origin === upstream.origin && paths.has(destination.pathname) && !destination.search && !destination.hash) headers.location = destination.pathname;
          else if (destination.href === external) headers.location = external;
          else return res.writeHead(502, security).end();
        }
        return res.writeHead(result.status, headers).end(req.method === 'HEAD' ? undefined : await result.text());
      } catch { return res.writeHead(502, security).end(); }
    }, port);
  } catch (error) { await new Promise(resolve => upstream.server.close(resolve)); throw error; }
  return { localUrl: proxy.origin + '/beta-proxy/bill/', publicUrl: publicOrigin + '/beta-proxy/bill/', async close() { await Promise.all([proxy.server, upstream.server].map(server => new Promise(resolve => server.close(resolve)))); } };
}
export async function smokeBetaProxyDiagnostic(service) {
  const request = (path, options = {}) => fetch(new URL(path, service.localUrl), { ...options, redirect: 'manual', signal: AbortSignal.timeout(3000) });
  const bill = await request('/beta-proxy/bill/');
  const form = await request('/beta-proxy/form/');
  const body = await form.text();
  const asset = await request('/beta-proxy/style.css');
  const redirect = await request('/beta-proxy/redirect/');
  const head = await request('/beta-proxy/form/', { method: 'HEAD' });
  const post = await request('/beta-proxy/form/', { method: 'POST' });
  const credentials = await request('/beta-proxy/form/', { headers: { authorization: 'fixture' } });
  const arbitrary = await request('/beta-proxy/form/?target=https://outside.invalid');
  const checks = {
    local_redirect: bill.status === 302 && bill.headers.get('location') === '/beta-proxy/form/',
    synthetic_page: form.status === 200 && body.includes('Проверка маршрута') && !/<(form|input)\b/i.test(body),
    asset: asset.status === 200 && (asset.headers.get('content-type') ?? '').startsWith('text/css'),
    external_redirect_only: redirect.status === 302 && redirect.headers.get('location') === external,
    head: head.status === 200 && await head.text() === '',
    post_blocked: post.status === 405,
    credentials_blocked: credentials.status === 400,
    arbitrary_target_blocked: arbitrary.status === 404,
  };
  return checks;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await startBetaProxyDiagnostic({ staging: process.env.BETA_PROXY_STAGING, httpsOrigin: process.env.BETA_PROXY_HTTPS_ORIGIN, port: Number(process.env.BETA_PROXY_PORT || 0) });
  if (process.argv.includes('--smoke')) {
    try { const checks = await smokeBetaProxyDiagnostic(service); console.log(JSON.stringify(checks, null, 2)); if (Object.values(checks).some(ok => !ok)) process.exitCode = 1; } finally { await service.close(); }
  } else {
  console.log(`Loopback: ${service.localUrl}\nConfigured HTTPS URL (requires separately configured operator-only ingress): ${service.publicUrl}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void service.close());
  }
}
