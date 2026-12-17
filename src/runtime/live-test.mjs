export function validateLiveTest(c, env) {
  const id = env.PAYKEEPER_LIVE_TEST_TELEGRAM_ID;
  const runId = env.PAYKEEPER_LIVE_TEST_RUN_ID;
  const guest = env.PAYKEEPER_LIVE_TEST_GUEST_ID;
  const tester = env.PAYKEEPER_LIVE_TEST_SECOND_TESTER_ID;
  const validId = value => /^[1-9]\d{0,14}$/.test(value ?? '') && Number.isSafeInteger(Number(value));
  let terminal;
  try { terminal = new URL(env.PAYKEEPER_TERMINAL_URL); } catch { throw new Error('Проверьте настройки реального платёжного теста.'); }
  if (c?.environment !== 'staging' || c.courseMode !== 'learning' || c.paymentMode !== 'paykeeper-live-test' ||
      (env.LEARNING_PAYKEEPER_SBP !== undefined && env.LEARNING_PAYKEEPER_SBP !== '1') ||
      (guest !== undefined && (!/^[1-9]\d{0,14}$/.test(guest) || !Number.isSafeInteger(Number(guest)) || guest === id || c.bot?.username?.toLowerCase() !== 'mycoursetestroombot')) ||
      (tester !== undefined && (!validId(tester) || tester === id || tester === guest ||
        c.bot?.username?.toLowerCase() !== 'mycoursetestroombot')) ||
      (runId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(runId)) ||
      env.LEARNING_PAYMENT_MODE !== 'paykeeper-live-test' || env.PAYKEEPER_LIVE_TEST_CONFIRMED !== '1' ||
      env.PAYKEEPER_TERMINAL_MODE !== 'live' || env.PAYKEEPER_FISCAL_PROFILE !== 'service_full_no_vat' ||
      !validId(id) ||
      !env.PAYKEEPER_API_LOGIN?.trim() || !env.PAYKEEPER_API_PASSWORD?.trim() ||
      terminal.protocol !== 'https:' || terminal.username || terminal.password || terminal.pathname !== '/' || terminal.search || terminal.hash ||
      ['demo.paykeeper.ru', 'testgw.paykeeper.ru'].includes(terminal.hostname) ||
      ['PAYKEEPER_SANDBOX_CONFIRMED', 'PAYKEEPER_SANDBOX_PSTYPE', 'PAYKEEPER_DEMO_PREVIEW_TELEGRAM_ID', 'PAYKEEPER_DEMO_PREVIEW_METHOD', 'PAYKEEPER_POST_SECRET', 'PAYKEEPER_CALLBACK_LISTEN_HOST'].some(key => env[key])) throw new Error('Проверьте настройки реального платёжного теста.');
  return { id: Number(id), origin: terminal.origin, ...(guest !== undefined ? { guestId: Number(guest) } : {}), ...(tester !== undefined ? { testerId: Number(tester) } : {}), ...(runId !== undefined ? { runId } : {}) };
}

