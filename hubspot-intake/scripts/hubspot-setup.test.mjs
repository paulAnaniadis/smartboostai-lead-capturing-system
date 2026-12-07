import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, PROPERTIES } from './hubspot-setup.mjs';

const reply = (status, body = '') => ({ status, text: async () => body });

test('creates both unique properties with the token', async () => {
  const calls = [];
  const out = await setup('pat-x', async (url, init) => { calls.push({ url, init }); return reply(201); });
  assert.equal(calls.length, PROPERTIES.length);
  assert.match(calls[0].url, /\/crm\/v3\/properties\/contacts$/);
  assert.match(calls[1].url, /\/crm\/v3\/properties\/deals$/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer pat-x');
  for (const c of calls) assert.equal(JSON.parse(c.init.body).hasUniqueValue, true);
  assert.deepEqual(out, ['contacts.intake_contact_id: created', 'deals.intake_inquiry_id: created']);
});

test('409 means it already exists (safe to run again)', async () => {
  const out = await setup('t', async () => reply(409, '{"message":"already exists"}'));
  assert.deepEqual(out, ['contacts.intake_contact_id: already exists', 'deals.intake_inquiry_id: already exists']);
});

test('any other status stops with the reason', async () => {
  await assert.rejects(setup('t', async () => reply(403, '{"category":"MISSING_SCOPES"}')), /HTTP 403 .*MISSING_SCOPES/);
});
