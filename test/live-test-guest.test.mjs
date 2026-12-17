import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateLiveTest } from '../src/runtime/live-test.mjs';
import { privateUpdateFor, guestFlow, guestOutbound } from '../src/runtime/guest.mjs';

const contract = { environment: 'staging', courseMode: 'learning', paymentMode: 'paykeeper-live-test', bot: { username: 'MyCourseTestRoomBot' } };
const env = { LEARNING_PAYMENT_MODE: 'paykeeper-live-test', PAYKEEPER_LIVE_TEST_CONFIRMED: '1', PAYKEEPER_LIVE_TEST_TELEGRAM_ID: '11', PAYKEEPER_TERMINAL_MODE: 'live', PAYKEEPER_FISCAL_PROFILE: 'service_full_no_vat', PAYKEEPER_TERMINAL_URL: 'https://merchant.example/', PAYKEEPER_API_LOGIN: 'fixture', PAYKEEPER_API_PASSWORD: 'fixture', PAYKEEPER_LIVE_TEST_GUEST_ID: '22' };
test('guest opt-in is limited to the named test bot and distinct valid ID', () => {
  assert.equal(validateLiveTest(contract, env).guestId, 22);
  for (const id of ['', '0', '11', '1,2', '9999999999999999']) {
    assert.throws(() => validateLiveTest(contract, { ...env, PAYKEEPER_LIVE_TEST_GUEST_ID: id }));
  }
  assert.throws(() => validateLiveTest({ ...contract, bot: { username: 'other_bot' } }, env));
});
test('guest accepts only matching private sender and callback contexts', () => {
  const message = { chat: { id: 22, type: 'private' }, from: { id: 22 } };
  assert.ok(privateUpdateFor({ message }, 22));
  assert.ok(privateUpdateFor({ callback_query: { id: 'q', from: { id: 22 }, message: { ...message, message_id: 1 } } }, 22));
  for (const update of [{ message: { ...message, from: { id: 11 } } }, { message: { ...message, chat: { id: 22, type: 'group' } } }, { message: { ...message, from: { id: 22, is_bot: true } } }, { callback_query: { id: 'q', from: { id: 22 }, message } }, { message, callback_query: {} }]) assert.equal(privateUpdateFor(update, 22), false);
});
test('guest flow exposes free lesson only and restricts outbound calls', () => {
  const flow = guestFlow(new Map([['lesson-1', {}]]));
  assert.equal(flow(22, 'demo').clip, 'lesson-1');
  for (const action of ['buy', 'admin', 'documents', 'provider-parent:foo', 'input']) assert.equal(flow(22, action), undefined);
  const calls = [], call = guestOutbound((...args) => calls.push(args), 22, 'q');
  call('sendMessage', { chat_id: 22 }); call('answerCallbackQuery', { callback_query_id: 'q' });
  for (const [method, params] of [['sendMessage', { chat_id: 11 }], ['answerCallbackQuery', { callback_query_id: 'other' }], ['sendInvoice', { chat_id: 22 }]]) assert.throws(() => call(method, params));
  assert.equal(calls.length, 2);
});
