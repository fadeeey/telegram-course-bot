export function validateLive(c, env) {
  let terminal;
  try { terminal = new URL(env.PAYKEEPER_TERMINAL_URL); } catch { throw new Error('Проверьте настройки PayKeeper для production.'); }
  const incompatible = ['PAYKEEPER_LIVE_TEST_CONFIRMED', 'PAYKEEPER_LIVE_TEST_TELEGRAM_ID', 'PAYKEEPER_LIVE_TEST_RUN_ID',
    'PAYKEEPER_SANDBOX_CONFIRMED', 'PAYKEEPER_SANDBOX_PSTYPE', 'PAYKEEPER_DEMO_PREVIEW_TELEGRAM_ID',
    'PAYKEEPER_DEMO_PREVIEW_METHOD', 'PAYKEEPER_POST_SECRET', 'PAYKEEPER_CALLBACK_LISTEN_HOST', 'COURSE_USE_FIXTURES'];
  if ((env.LEARNING_PAYKEEPER_SBP !== undefined && env.LEARNING_PAYKEEPER_SBP !== '1') || c?.environment !== 'production' || c.courseMode !== 'learning' || c.paymentMode !== 'paykeeper-live' ||
      env.LEARNING_PAYMENT_MODE !== 'paykeeper-live' || env.PAYKEEPER_LIVE_CONFIRMED !== '1' ||
      env.PAYKEEPER_TERMINAL_MODE !== 'live' || env.PAYKEEPER_FISCAL_PROFILE !== 'service_full_no_vat' ||
      !env.PAYKEEPER_API_LOGIN?.trim() || !env.PAYKEEPER_API_PASSWORD?.trim() || incompatible.some(key => Object.hasOwn(env, key)) ||
      Object.keys(env).some(key => /^(?:PAYKEEPER_LIVE_TEST_|PAYKEEPER_SANDBOX_|PAYKEEPER_DEMO_|PAYKEEPER_TEST_)/.test(key)) ||
      terminal.protocol !== 'https:' || terminal.username || terminal.password || terminal.pathname !== '/' || terminal.search || terminal.hash ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(terminal.hostname) ||
      ['demo.paykeeper.ru', 'testgw.paykeeper.ru'].includes(terminal.hostname) ||
      ![terminal.origin, terminal.origin + '/'].includes(env.PAYKEEPER_TERMINAL_URL)) throw new Error('Проверьте настройки PayKeeper для production.');
  return { origin: terminal.origin };
}
