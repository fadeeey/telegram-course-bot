export function syntheticTelegram({ updates = [], onRequest = () => {} } = {}) {
  const requests = [];
  let message = 0;
  const request = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://api.telegram.org' || !parsed.pathname.startsWith('/bot123456:synthetic_test_token/')) throw new Error('Forbidden synthetic API target');
    const method = parsed.pathname.split('/').pop();
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
    requests.push({ method, body });
    onRequest(method, body);
    let result;
    if (method === 'getMe') result = { id: 123456, username: 'synthetic_bot' };
    else if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'getUpdates') {
      result = updates.filter(x => x.update_id >= body.offset);
      if (!result.length) await new Promise(resolve => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }); });
    } else if (method === 'sendMessage') result = { message_id: ++message };
    else result = true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  };
  return { request, requests };
}
