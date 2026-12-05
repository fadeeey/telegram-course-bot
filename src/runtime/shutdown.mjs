export function armShutdownDeadline(onTimeout, duration = 30000) {
  const timer = setTimeout(onTimeout, duration);
  timer.unref();
  return () => clearTimeout(timer);
}

export function closeServerOnAbort(server, signal) {
  let closing;
  const close = () => {
    if (!closing) closing = new Promise(resolve => {
      if (!server.listening) return resolve();
      server.close(error => resolve(error));
    });
    return closing;
  };
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) close();
  return async () => { signal.removeEventListener('abort', close); const error = await close(); if (error) throw error; };
}

export async function cleanupAll(steps) {
  const errors = [];
  for (const step of steps) {
    try { await step?.(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Runtime cleanup failed');
}
