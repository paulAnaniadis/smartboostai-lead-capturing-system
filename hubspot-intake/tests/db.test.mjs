// Integration tests for the intake database functions. Run with hubspot-intake/scripts/test-db.sh,
// which starts a throwaway Postgres and sets DATABASE_URL.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
after(() => pool.end());

const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
const one = async (sql, params = []) => (await q(sql, params))[0];

// Tests share one database: start each from empty tables (settings stay).
beforeEach(async () => {
  await q(`truncate intake.outbox, intake.review_queue, intake.inquiry_events, intake.inquiries,
           intake.contact_identifiers, intake.contacts, intake.raw_events, intake.ops_alerts restart identity cascade`);
  await q(`update intake.settings set wa_burst = interval '60 seconds', wa_burst_max = interval '5 minutes'`);
});

const T0 = '2026-12-07T09:00:00Z';

async function capture(channel = 'website', { externalId = randomUUID(), sender = null, at = T0, payload = {}, hash = null } = {}) {
  return one('select * from intake.capture_raw_event($1, $2, $3, $4, $5, $6)', [channel, externalId, sender, at, payload, hash]);
}

function lead(over = {}) {
  return {
    channel: 'website', category: 'sales', priority: 'high',
    first_name: 'Sarah', last_name: 'Mitchell', full_name: 'Sarah Mitchell', name_tokens: ['sarah', 'mitchell'],
    company: 'Bright Dental', phones: [{ e164: '+61491570156', raw: '0491 570 156', origin: 'form' }],
    emails: [{ value: 'sarah@brightdental.example', raw: 'sarah@brightdental.example', origin: 'form' }],
    subject: 'Website form', summary: 'Wants a quote', interest: 'IT support', message: 'Need IT support', context: {},
    ...over,
  };
}

async function ingest(l, opts = {}) {
  const raw = await capture(opts.channel ?? l.channel, opts);
  const r = await one('select intake.ingest_lead($1, $2) as r', [[raw.raw_event_id], l]);
  return { rawId: raw.raw_event_id, ...r.r };
}

const count = async (table, where = 'true') => Number((await one(`select count(*) n from intake.${table} where ${where}`)).n);

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

test('capture: the same event twice is stored once', async () => {
  const a = await capture('email', { externalId: '<m1@x>' });
  const b = await capture('email', { externalId: '<m1@x>' });
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(a.raw_event_id, b.raw_event_id);
});

test('capture website: double submit (same content, new key) inside 10 minutes is one event; parallel too', async () => {
  const [a, b] = await Promise.all([
    capture('website', { externalId: 'web:h1:1', hash: 'h1' }),
    capture('website', { externalId: 'web:h1:2', hash: 'h1' }),
  ]);
  assert.equal([a.created, b.created].filter(Boolean).length, 1);
  assert.equal(a.raw_event_id, b.raw_event_id);
  await q(`update intake.raw_events set received_at = now() - interval '11 minutes'`);
  assert.equal((await capture('website', { externalId: 'web:h1:3', hash: 'h1' })).created, true);
});

test('capture: unknown channel and empty id are rejected', async () => {
  await assert.rejects(capture('fax'), /unknown channel/);
  await assert.rejects(capture('email', { externalId: ' ' }), /external_id is required/);
});

// ---------------------------------------------------------------------------
// Claim units (WhatsApp bursts)
// ---------------------------------------------------------------------------

test('claim: a WhatsApp burst waits for silence, then comes as ONE unit, in order', async () => {
  for (const [i, sec] of [[1, 0], [2, 5], [3, 9]]) {
    await capture('whatsapp', { externalId: `wamid.${i}`, sender: '61491570156',
      at: new Date(Date.parse(T0) + sec * 1000).toISOString(), payload: { n: i } });
  }
  await capture('email', { externalId: '<e1@x>', sender: 'a@b.example' });
  let units = await q('select * from intake.claim_units(10)');
  assert.deepEqual(units.map((u) => u.channel), ['email'], 'the WhatsApp sender is still typing');

  await q(`update intake.raw_events set received_at = now() - interval '2 minutes' where channel = 'whatsapp'`);
  units = await q('select * from intake.claim_units(10)');
  assert.equal(units.length, 1);
  assert.equal(units[0].raw_event_ids.length, 3);
  assert.deepEqual(units[0].payloads.map((p) => p.n), [1, 2, 3]);
  assert.equal(units[0].settings.default_region, 'AU');
  assert.equal(units[0].settings.dedup_window, '48:00:00');
});

test('claim: someone who never stops typing is still processed after wa_burst_max', async () => {
  await capture('whatsapp', { externalId: 'wamid.a', sender: '61400000001' });
  await q(`update intake.raw_events set received_at = now() - interval '6 minutes'`);
  await capture('whatsapp', { externalId: 'wamid.b', sender: '61400000001' });
  const units = await q('select * from intake.claim_units(10)');
  assert.equal(units.length, 1);
  assert.equal(units[0].raw_event_ids.length, 1);
});

test('claim: two workers never get the same event; an expired lease is claimed again', async () => {
  for (let i = 0; i < 6; i++) await capture('website', { externalId: `w${i}` });
  const [a, b] = await Promise.all([q('select * from intake.claim_units(3)'), q('select * from intake.claim_units(3)')]);
  const ids = [...a, ...b].flatMap((u) => u.raw_event_ids);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 6);
  await q(`update intake.raw_events set locked_until = now() - interval '1 second'`);
  assert.equal((await q('select * from intake.claim_units(10)')).length, 6);
});

test('failed: backoff, then dead after 5 attempts', async () => {
  const r = await capture('website', { externalId: 'x' });
  let res;
  for (let i = 0; i < 5; i++) {
    await q(`update intake.raw_events set next_attempt_at = now() - interval '1 second'`);
    await q('select * from intake.claim_units(10)');
    res = (await one('select intake.mark_failed($1, $2) as r', [[r.raw_event_id], 'OpenAI HTTP 503'])).r;
  }
  assert.deepEqual(res, { status: 'dead', attempts: 5, alert: true });
  assert.equal((await one('select intake.health_report() h')).h.dead_raw_events, 1);
  assert.equal((await one('select intake.reprocess_raw_event($1) ok', [r.raw_event_id])).ok, true);
  assert.equal((await one('select status from intake.raw_events')).status, 'pending');
});

// ---------------------------------------------------------------------------
// ingest_lead
// ---------------------------------------------------------------------------

test('ingest: new person → contact, identifiers, inquiry, one hubspot_sync in the outbox', async () => {
  const r = await ingest(lead());
  assert.equal(r.status, 'processed');
  assert.equal(r.contact_created, true);
  assert.equal(r.action, 'created');
  assert.equal(await count('contact_identifiers'), 2);
  const o = await q('select kind, dedup_key from intake.outbox');
  assert.deepEqual(o, [{ kind: 'hubspot_sync', dedup_key: `hubspot_sync:${r.inquiry_id}` }]);
  assert.equal((await one('select status from intake.raw_events')).status, 'processed');
});

test('ingest: the same person on WhatsApp (no email) the same day → same contact, a note, NO new deal', async () => {
  const first = await ingest(lead());
  const second = await ingest(lead({ channel: 'whatsapp', emails: [], first_name: null, last_name: null, name_tokens: [],
    phones: [{ e164: '+61491570156', raw: '+61491570156', origin: 'whatsapp' }], message: 'Also after-hours support?' }),
  { channel: 'whatsapp', sender: '61491570156', at: '2026-12-07T15:00:00Z' });
  assert.equal(second.contact_id, first.contact_id);
  assert.equal(second.action, 'touch');
  assert.equal(second.inquiry_id, first.inquiry_id);
  assert.equal(await count('contacts'), 1);
  assert.equal(await count('inquiries'), 1);
  const note = await one(`select * from intake.outbox where kind = 'hubspot_note'`);
  const sync = await one(`select * from intake.outbox where kind = 'hubspot_sync'`);
  assert.equal(note.depends_on, sync.id);
  assert.equal(note.payload.message, 'Also after-hours support?');
  assert.equal((await one('select touch_count from intake.inquiries')).touch_count, 2);
});

test('ingest: the same person from a NEW email but the same phone → same contact, new email added', async () => {
  const first = await ingest(lead());
  const second = await ingest(lead({ channel: 'email', emails: [{ value: 's.mitchell@gmail.example', raw: 's.mitchell@gmail.example', origin: 'email_from' }] }),
    { channel: 'email' });
  assert.equal(second.contact_id, first.contact_id);
  const emails = (await q(`select value_normalized from intake.contact_identifiers where kind = 'email' order by id`)).map((r) => r.value_normalized);
  assert.deepEqual(emails, ['sarah@brightdental.example', 's.mitchell@gmail.example']);
});

test('ingest: after the window, or for a different category → a new inquiry (returning)', async () => {
  const a = await ingest(lead());
  const b = await ingest(lead({ category: 'service', priority: 'normal' }), { at: '2026-12-07T10:00:00Z' });
  assert.notEqual(b.inquiry_id, a.inquiry_id);
  assert.equal(b.is_returning, false);
  const c = await ingest(lead(), { at: '2026-12-10T09:00:00Z' });
  assert.notEqual(c.inquiry_id, a.inquiry_id);
  assert.equal(c.is_returning, true);
});

test('ingest: the window counts from when the message was sent (a backlog after downtime still dedups)', async () => {
  const a = await ingest(lead(), { at: '2026-11-01T09:00:00Z' });
  const b = await ingest(lead(), { at: '2026-11-02T08:00:00Z' }); // processed "today", sent 23 h later
  assert.equal(b.inquiry_id, a.inquiry_id);
});

test('ingest: email of one contact + phone of another → attached to the phone, possible_merge for a human', async () => {
  const byEmail = await ingest(lead({ phones: [] }));
  const byPhone = await ingest(lead({ emails: [{ value: 'other@client.example', raw: 'x', origin: 'form' }] }), { at: '2026-12-08T12:00:00Z' });
  assert.notEqual(byEmail.contact_id, byPhone.contact_id);
  const r = await ingest(lead(), { at: '2026-12-09T12:00:00Z' });
  assert.equal(r.contact_id, byPhone.contact_id);
  const rv = await one(`select * from intake.review_queue where kind = 'possible_merge'`);
  assert.equal(rv.blocking, false);
  assert.equal(rv.related_contact_id, byEmail.contact_id);
  assert.equal(await count('contacts'), 2, 'never merged automatically');
});

test('ingest: same phone, completely different name → attached + name_mismatch flag', async () => {
  await ingest(lead());
  await ingest(lead({ first_name: 'Tom', last_name: 'Reed', full_name: 'Tom Reed', name_tokens: ['tom', 'reed'], emails: [] }),
    { at: '2026-12-09T09:00:00Z' });
  assert.equal(await count('contacts'), 1);
  assert.equal(await count('review_queue', `kind = 'name_mismatch'`), 1);
});

test('ingest: only placeholders → waits for a human (blocking), nothing created', async () => {
  const r = await ingest(lead({ phones: [{ e164: '+61400000000', raw: '0400000000' }], emails: [{ value: 'test@test.com', raw: 'test@test.com' }] }));
  assert.deepEqual({ status: r.status, review: r.review }, { status: 'needs_review', review: 'placeholder' });
  assert.equal(await count('contacts'), 0);
  assert.equal((await one('select status from intake.raw_events')).status, 'needs_review');
  assert.equal((await one('select blocking from intake.review_queue')).blocking, true);
});

test('ingest: twice for the same event → already_processed, nothing doubled', async () => {
  const r = await ingest(lead());
  const again = (await one('select intake.ingest_lead($1, $2) as r', [[r.rawId], lead()])).r;
  assert.equal(again.status, 'already_processed');
  assert.deepEqual(again.inquiries, [r.inquiry_id]);
  assert.equal(await count('inquiries'), 1);
  assert.equal(await count('outbox'), 1);
});

test('ingest: the SAME person on two channels in the SAME second → one contact (no race)', async () => {
  const a = await capture('email', { externalId: '<race@x>' });
  const b = await capture('whatsapp', { externalId: 'wamid.race', sender: '61491570156' });
  const [ra, rb] = await Promise.all([
    one('select intake.ingest_lead($1, $2) as r', [[a.raw_event_id], lead({ channel: 'email' })]),
    one('select intake.ingest_lead($1, $2) as r', [[b.raw_event_id], lead({ channel: 'whatsapp', emails: [] })]),
  ]);
  assert.equal(ra.r.contact_id, rb.r.contact_id);
  assert.equal(await count('contacts'), 1);
  assert.equal(await count('inquiries'), 1);
});

test('ingest: invalid data from upstream is an error (retried + alerted), never stored', async () => {
  const raw = await capture('website');
  await assert.rejects(one('select intake.ingest_lead($1, $2)', [[raw.raw_event_id], lead({ phones: [{ e164: '0491' }] })]), /invalid phone/);
  await assert.rejects(one('select intake.ingest_lead($1, $2)', [[raw.raw_event_id], lead({ category: 'irrelevant' })]), /category/);
  assert.equal(await count('contacts'), 0);
});

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

test('outbox: a follow-up note waits until the contact exists in HubSpot', async () => {
  await ingest(lead());
  await ingest(lead({ channel: 'whatsapp', emails: [] }), { channel: 'whatsapp', at: '2026-12-07T10:00:00Z' });
  let claimed = await q('select outbox_id, kind, item from intake.claim_outbox(10)');
  assert.deepEqual(claimed.map((c) => c.kind), ['hubspot_sync']);
  const item = claimed[0].item;
  assert.equal(item.contact.emails[0], 'sarah@brightdental.example');
  assert.equal(item.settings.hubspot.contact_id_property, 'intake_contact_id');
  assert.equal(item.source_event.channel, 'website');

  await q('select intake.save_outbox_progress($1, $2)', [claimed[0].outbox_id, { contact_id: '501', searched: true }]);
  assert.deepEqual((await one('select state from intake.outbox where id = $1', [claimed[0].outbox_id])).state, { contact_id: '501', searched: true });

  const done = (await one('select intake.complete_outbox($1, $2) r', [claimed[0].outbox_id, { contact_id: '501', deal_id: '900' }])).r;
  assert.deepEqual(done.queued, ['slack_notify', 'reply_draft']);
  assert.equal((await one('select hubspot_contact_id from intake.contacts')).hubspot_contact_id, '501');
  assert.equal((await one('select hubspot_deal_id from intake.inquiries')).hubspot_deal_id, '900');

  claimed = await q('select kind, item from intake.claim_outbox(10)');
  assert.deepEqual(claimed.map((c) => c.kind).sort(), ['hubspot_note', 'reply_draft', 'slack_notify']);
  assert.equal(claimed[0].item.contact.hubspot_contact_id, '501');
  assert.equal(claimed[0].item.inquiry.hubspot_deal_id, '900');
});

test('outbox: service requests get a draft but no Slack; completing twice changes nothing', async () => {
  await ingest(lead({ category: 'service', priority: 'normal' }));
  const [c] = await q('select outbox_id from intake.claim_outbox(10)');
  assert.deepEqual((await one('select intake.complete_outbox($1, $2) r', [c.outbox_id, { contact_id: '1' }])).r.queued, ['reply_draft']);
  assert.equal((await one('select intake.complete_outbox($1, $2) r', [c.outbox_id, { contact_id: '1' }])).r.status, 'already_sent');
  assert.equal(await count('outbox'), 2);
});

test('outbox: two of our contacts mapped to one HubSpot contact → possible_merge; HubSpot duplicates → review', async () => {
  await ingest(lead({ phones: [] }));
  await ingest(lead({ emails: [{ value: 'b@client.example', raw: 'b' }] }), { at: '2026-12-08T09:00:00Z' });
  const claimed = await q('select outbox_id from intake.claim_outbox(10) order by outbox_id');
  await one('select intake.complete_outbox($1, $2)', [claimed[0].outbox_id, { contact_id: '777' }]);
  await one('select intake.complete_outbox($1, $2)', [claimed[1].outbox_id, { contact_id: '777', hubspot_duplicates: ['777', '778'] }]);
  assert.equal(await count('review_queue', `kind = 'possible_merge'`), 1);
  assert.equal(await count('review_queue', `kind = 'hubspot_duplicates'`), 1);
});

test('outbox: transient failure keeps the checkpoint and backs off; permanent → dead → retry_outbox', async () => {
  await ingest(lead());
  const [c] = await q('select outbox_id from intake.claim_outbox(10)');
  await q('select intake.save_outbox_progress($1, $2)', [c.outbox_id, { contact_id: '501' }]);
  const f = (await one('select intake.mark_outbox_failed($1, $2) r', [c.outbox_id, 'HubSpot HTTP 503'])).r;
  assert.equal(f.status, 'failed');
  const o = await one('select * from intake.outbox');
  assert.ok(new Date(o.next_attempt_at) > new Date());
  assert.equal(o.state.contact_id, '501');
  assert.equal((await q('select * from intake.claim_outbox(10)')).length, 0, 'not before the backoff');
  await q(`update intake.outbox set next_attempt_at = now() - interval '1 second'`);
  const [again] = await q('select item from intake.claim_outbox(10)');
  assert.equal(again.item.state.contact_id, '501');
  const d = (await one('select intake.mark_outbox_failed($1, $2, true) r', [c.outbox_id, 'HubSpot 401'])).r;
  assert.deepEqual(d, { status: 'dead', attempts: 2, alert: true });
  const h = (await one('select intake.health_report() h')).h;
  assert.equal(h.dead_deliveries[0].kind, 'hubspot_sync');
  assert.equal((await one('select intake.retry_outbox($1) ok', [c.outbox_id])).ok, true);
  assert.equal((await one('select status, attempts from intake.outbox')).status, 'pending');
});

// ---------------------------------------------------------------------------
// Monitoring, merge, retention, permissions
// ---------------------------------------------------------------------------

test('alerts: the same key at most once per interval', async () => {
  const send = async () => (await one(`select intake.ops_alert_should_send('k1', interval '1 hour') s`)).s;
  assert.equal(await send(), true);
  assert.equal(await send(), false);
  await q(`update intake.ops_alerts set last_sent_at = now() - interval '2 hours'`);
  assert.equal(await send(), true);
});

test('health: silent channels and reviews waiting more than an hour', async () => {
  await q(`update intake.settings set updated_at = now() - interval '4 days'`);
  const r = await ingest(lead({ phones: [], emails: [] }));
  assert.equal(r.review, 'no_identifier');
  await q(`update intake.review_queue set created_at = now() - interval '2 hours'`);
  const h = (await one('select intake.health_report() h')).h;
  assert.deepEqual(h.silent_channels.map((s) => s.channel).sort(), ['email', 'whatsapp']);
  assert.equal(h.waiting_for_human[0].kind, 'no_identifier');
});

test('merge by a human: identifiers and inquiries move, the merged contact points to the survivor', async () => {
  const a = await ingest(lead({ phones: [] }));
  const b = await ingest(lead({ emails: [] }), { at: '2026-12-08T09:00:00Z' });
  await q('select intake.merge_contacts($1, $2)', [a.contact_id, b.contact_id]);
  assert.equal(await count('contact_identifiers', `contact_id = '${a.contact_id}'`), 2);
  assert.equal((await one('select merged_into from intake.contacts where id = $1', [b.contact_id])).merged_into, a.contact_id);
  const c = await ingest(lead({ emails: [] }), { at: '2026-12-20T09:00:00Z' });
  assert.equal(c.contact_id, a.contact_id);
});

test('retention: ignored messages lose their content after 30 days', async () => {
  const r = await capture('email', { payload: { text: 'spam' } });
  await q('select intake.mark_ignored($1, $2)', [[r.raw_event_id], 'newsletter']);
  await q(`update intake.raw_events set received_at = now() - interval '31 days'`);
  assert.equal((await one('select intake.purge_old_payloads() n')).n, 1);
  assert.deepEqual((await one('select payload from intake.raw_events')).payload, {});
});

test('permissions: n8n_app can call the API but cannot read or change any table', async () => {
  const c = await pool.connect();
  try {
    await c.query('set role n8n_app');
    await assert.rejects(c.query('select * from intake.contacts'), /permission denied/);
    await assert.rejects(c.query('update intake.settings set config = $1', [{}]), /permission denied/);
    const r = await c.query(`select * from intake.capture_raw_event('website', 'perm-test', null, now(), '{}')`);
    assert.equal(r.rows[0].created, true);
    await assert.rejects(c.query(`select * from public.intake_capture_whatsapp('w', '1', now(), '{}')`), /permission denied/);
  } finally {
    await c.query('reset role');
    c.release();
  }
});
