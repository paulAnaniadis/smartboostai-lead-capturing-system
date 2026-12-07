import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWhatsAppWebhook } from './handler.js';

const SECRET = 'app-secret-32-chars-long-xxxxxxx';
const sign = (body) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

function webhook(field, value) {
  return { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field, value }] }] };
}
const inbound = (id, from, text, phoneNumberId = '999') => webhook('messages', {
  messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId, display_phone_number: '61290000000' },
  contacts: [{ wa_id: from, profile: { name: 'Sarah' } }],
  messages: [{ id, from, timestamp: '1796634000', type: 'text', text: { body: text } }],
});

async function post(body, { signature, phoneNumberId, fail = false } = {}) {
  const raw = JSON.stringify(body);
  const captured = [];
  const res = await handleWhatsAppWebhook(new Request('https://x/intake-whatsapp', {
    method: 'POST', body: raw, headers: { 'x-hub-signature-256': signature ?? sign(raw) },
  }), {
    appSecret: SECRET, verifyToken: 'vt', phoneNumberId,
    capture: async (ev) => { if (fail) throw new Error('db down'); captured.push(ev); },
  });
  return { status: res.status, captured };
}

test('inbound message: stored with the sender number and the wamid as key', async () => {
  const { status, captured } = await post(inbound('wamid.A', '61491570156', 'Hi, quote please'));
  assert.equal(status, 200);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].external_id, 'wamid.A');
  assert.equal(captured[0].sender, '61491570156');
  assert.equal(captured[0].payload.message.text.body, 'Hi, quote please');
  assert.equal(captured[0].payload.contact.profile.name, 'Sarah');
});

test('wrong or missing signature → 401, nothing stored', async () => {
  const r = await post(inbound('wamid.B', '61491570156', 'x'), { signature: 'sha256=00' });
  assert.equal(r.status, 401);
  assert.equal(r.captured.length, 0);
});

test('echoes of our own replies, status updates and other numbers are not stored', async () => {
  const echo = webhook('smb_message_echoes', { metadata: { phone_number_id: '999' }, message_echoes: [{ id: 'wamid.E', from: '61290000000', to: '61491570156', type: 'text', text: { body: 'ok' } }] });
  assert.equal((await post(echo)).captured.length, 0);
  const statuses = webhook('messages', { metadata: { phone_number_id: '999' }, statuses: [{ id: 'wamid.S', status: 'read' }] });
  assert.equal((await post(statuses)).captured.length, 0);
  assert.equal((await post(inbound('wamid.O', '61491570156', 'x', '111'), { phoneNumberId: '999' })).captured.length, 0);
});

test('database down → 500, so Meta retries later (the capture is idempotent)', async () => {
  assert.equal((await post(inbound('wamid.F', '61491570156', 'x'), { fail: true })).status, 500);
});

test('Meta verification handshake', async () => {
  const ok = await handleWhatsAppWebhook(new Request('https://x/?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42'), { appSecret: SECRET, verifyToken: 'vt', capture: async () => {} });
  assert.equal(await ok.text(), '42');
  const bad = await handleWhatsAppWebhook(new Request('https://x/?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42'), { appSecret: SECRET, verifyToken: 'vt', capture: async () => {} });
  assert.equal(bad.status, 403);
});
