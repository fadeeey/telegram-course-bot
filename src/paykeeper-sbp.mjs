// Only the configured terminal and an already-authorized active invoice are accepted.
export async function existingInvoiceSbpLink({ terminal, invoiceId, fetcher = fetch }) {
  const endpoint = new URL(terminal);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || !/^\d{1,40}$/.test(invoiceId)) throw Error('Invalid invoice');
  endpoint.pathname = '/bill/' + invoiceId;
  endpoint.search = new URLSearchParams({ pstype: 'sbp_default', returnFormat: 'json' });
  const response = await fetcher(endpoint, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (!response.ok || response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) throw Error('Unavailable');
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) throw Error('Response too large');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const link = body?.qr_link;
  if (typeof link !== 'string' || link.length > 2048 || !/^https:\/\/qr\.nspk\.ru\//.test(link) || /\s/.test(link)) throw Error('Unknown response');
  const qr = new URL(link);
  if (qr.origin !== 'https://qr.nspk.ru' || qr.username || qr.password || qr.hash || !/^\/[A-Za-z0-9_-]+$/.test(qr.pathname)) throw Error('Unknown response');
  return link;
}
