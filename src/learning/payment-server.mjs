import { createServer } from 'node:http';
import { AppError } from '../store.mjs';

// Expose only the signed provider callback; TLS termination belongs to the sandbox deployment.
export function createLearningPaymentServer(payments) {
  if (!payments) throw new Error('Тестовая оплата не настроена.');
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    try {
      if (request.method !== 'POST' || request.url !== '/payments/paykeeper/notify') throw new AppError(404, 'Маршрут недоступен.');
      if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw new AppError(415, 'Неверный тип запроса.');
      let size = 0; const chunks = [];
      for await (const chunk of request) { size += chunk.length; if (size > 16384) throw new AppError(413, 'Запрос слишком большой.'); chunks.push(chunk); }
      const result = await payments.notify(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(200); response.end(result);
    } catch (error) {
      response.writeHead(error instanceof AppError ? error.status : 503);
      response.end(error instanceof AppError ? error.message : 'Повторите позже.');
    }
  });
}
