import { createServer } from 'node:http';
export async function startHealth(port = 8082) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Проверьте настройки health.');
  let lastPoll = 0, draining = false;
  const server = createServer((req, res) => {
    const live = req.url === '/livez';
    const ready = req.url === '/healthz' && !draining && lastPoll > 0 && Date.now() - lastPoll < 90000;
    res.writeHead(live || ready ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: live || ready }));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { address: server.address(), poll: () => { lastPoll = Date.now(); }, drain: () => { draining = true; }, close: () => new Promise(resolve => server.close(resolve)) };
}
