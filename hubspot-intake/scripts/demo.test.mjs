import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whatsAppBody, signMeta, SCENARIOS } from './demo.mjs';
import { handleWhatsAppWebhook } from '../whatsapp/handler.js';

test('the demo WhatsApp request passes the real receiver (signature, number filter, sender)', async () => {
  const raw = JSON.stringify(whatsAppBody(['hello', 'second'], { phoneNumberId: '777', waId: '61491570156', name: 'Sarah M' }));
  const captured = [];
  const res = await handleWhatsAppWebhook(new Request('https://x/intake-whatsapp', {
    method: 'POST', body: raw, headers: { 'x-hub-signature-256': signMeta(raw, 'secret') },
  }), { appSecret: 'secret', verifyToken: 'vt', phoneNumberId: '777', capture: async (ev) => { captured.push(ev); } });
  assert.equal(res.status, 200);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].sender, '61491570156');
  assert.notEqual(captured[0].external_id, captured[1].external_id);
});

test('a wrong secret is refused like a forged request', async () => {
  const raw = JSON.stringify(whatsAppBody(['x'], { phoneNumberId: '777', waId: '61491570156', name: 'S' }));
  const res = await handleWhatsAppWebhook(new Request('https://x/intake-whatsapp', {
    method: 'POST', body: raw, headers: { 'x-hub-signature-256': signMeta(raw, 'wrong') },
  }), { appSecret: 'secret', verifyToken: 'vt', capture: async () => {} });
  assert.equal(res.status, 401);
});

test('every scenario has a title and a runner', () => {
  assert.deepEqual(Object.keys(SCENARIOS), ['1', '2', '3', '4', '5', '6']);
  for (const s of Object.values(SCENARIOS)) {
    assert.ok(s.title);
    assert.equal(typeof s.run, 'function');
  }
});
