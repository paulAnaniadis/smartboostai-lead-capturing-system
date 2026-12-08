import { test } from 'node:test';
import assert from 'node:assert/strict';
import { step, draftTarget, captureFromGmail } from '../src/index.js';
import { CFG, gmailMessage, aiResponse } from './helpers.js';

// ---------------------------------------------------------------------------
// A small in-memory HubSpot: contacts (email unique, custom property unique), deals, notes.
// ---------------------------------------------------------------------------

class FakeHubSpot {
  constructor() {
    this.contacts = new Map();
    this.deals = new Map();
    this.notes = new Map();
    this.assoc = []; // [fromType, fromId, toType, toId]
    this.next = 100;
    this.searchLag = new Set(); // ids not yet searchable
    this.calls = [];
  }

  contact(props) {
    const id = String(this.next++);
    this.contacts.set(id, { id, properties: { ...props } });
    return id;
  }

  handle(req) {
    this.calls.push(`${req.method} ${req.url.replace('https://api.hubapi.com', '')}`);
    const path = req.url.replace('https://api.hubapi.com', '');
    const ok = (statusCode, body) => ({ statusCode, body });
    let m;
    if (req.method === 'POST' && path === '/crm/v3/objects/contacts/search') {
      const results = [...this.contacts.values()].filter((c) => !this.searchLag.has(c.id)
        && req.body.filterGroups.some((g) => g.filters.every((f) => String(c.properties[f.propertyName] ?? '') === f.value)));
      return ok(200, { total: results.length, results });
    }
    if (req.method === 'GET' && (m = path.match(/^\/crm\/v3\/objects\/contacts\/(\d+)$/))) {
      const c = this.contacts.get(m[1]);
      if (!c) return ok(404, { message: 'Object not found' });
      return ok(200, c.mergedInto ? this.contacts.get(c.mergedInto) : c);
    }
    if (req.method === 'POST' && path === '/crm/v3/objects/contacts') {
      const p = req.body.properties;
      const byEmail = [...this.contacts.values()].find((c) => p.email && c.properties.email === p.email);
      if (byEmail) return ok(409, { message: `Contact already exists. Existing ID: ${byEmail.id}` });
      const byOurs = [...this.contacts.values()].find((c) => c.properties.intake_contact_id === p.intake_contact_id);
      if (byOurs) return ok(409, { message: 'A contact with this intake_contact_id already exists' });
      const id = this.contact(p);
      return ok(201, this.contacts.get(id));
    }
    if (req.method === 'PATCH' && (m = path.match(/^\/crm\/v3\/objects\/contacts\/(\d+)$/))) {
      const c = this.contacts.get(m[1]);
      const p = req.body.properties;
      if (p.email && [...this.contacts.values()].some((o) => o.id !== c.id && o.properties.email === p.email)) {
        return ok(409, { message: 'email already in use' });
      }
      Object.assign(c.properties, p);
      return ok(200, c);
    }
    if (req.method === 'POST' && path === '/crm/v3/objects/deals/search') {
      const results = [...this.deals.values()].filter((d) => !this.searchLag.has(d.id) && req.body.filterGroups.some((g) => g.filters.every((f) => {
        if (f.propertyName === 'associations.contact') return this.assoc.some((a) => a[0] === 'deal' && a[1] === d.id && a[3] === f.value);
        return String(d.properties[f.propertyName] ?? '') === f.value;
      })));
      return ok(200, { total: results.length, results });
    }
    if (req.method === 'POST' && path === '/crm/v3/objects/deals') {
      const p = req.body.properties;
      if ([...this.deals.values()].some((d) => d.properties.intake_inquiry_id === p.intake_inquiry_id)) {
        return ok(409, { message: 'duplicate intake_inquiry_id' });
      }
      const id = String(this.next++);
      this.deals.set(id, { id, properties: { ...p, hs_is_closed: 'false' } });
      for (const a of req.body.associations ?? []) this.assoc.push(['deal', id, 'contact', a.to.id]);
      return ok(201, this.deals.get(id));
    }
    if (req.method === 'POST' && path === '/crm/v3/objects/notes') {
      const id = String(this.next++);
      this.notes.set(id, { id, properties: req.body.properties, associations: req.body.associations });
      return ok(201, { id });
    }
    return ok(500, { message: `fake: unhandled ${req.method} ${path}` });
  }
}

// Runs the step loop like n8n does. `transport(req)` answers each request; `crashAfter` stops
// the run after N responses (state saved, like a checkpoint), returning the state.
function run(item, transport, { state = {}, crashAfter = Infinity } = {}) {
  let out = step({ item, state, response: null });
  let n = 0;
  while (out.type === 'request') {
    const resp = transport(out.request);
    n += 1;
    if (n > crashAfter) return { type: 'crashed', state: out.state };
    out = step({ item, state: out.state, response: resp });
  }
  return out;
}

const syncItem = (over = {}) => ({
  kind: 'hubspot_sync', settings: CFG, flags: [],
  inquiry: { id: 7, channel: 'website', category: 'sales', priority: 'high', summary: 'Quote for 3 clinics',
    interest: 'IT support', message: 'Need IT support for 3 clinics', first_seen_at: '2026-12-07T09:00:00Z', hubspot_deal_id: null, ...over.inquiry },
  contact: { id: 'c-uuid-1', first_name: 'Sarah', last_name: 'Mitchell', company: 'Bright Dental',
    emails: ['sarah@brightdental.example'], phones: ['+61491570156'], hubspot_contact_id: null, ...over.contact },
  ...(over.root ?? {}),
});

test('new person: contact created with our id, deal created and associated, note on both', () => {
  const hs = new FakeHubSpot();
  const out = run(syncItem(), (r) => hs.handle(r));
  assert.equal(out.type, 'done');
  assert.equal(hs.contacts.size, 1);
  const [c] = hs.contacts.values();
  assert.equal(c.properties.intake_contact_id, 'c-uuid-1');
  assert.equal(c.properties.phone, '+61491570156');
  assert.equal(c.properties.lifecyclestage, 'lead');
  assert.equal(hs.deals.size, 1);
  const [d] = hs.deals.values();
  assert.equal(d.properties.intake_inquiry_id, '7');
  assert.equal(d.properties.dealname, 'Bright Dental – IT support');
  assert.ok(hs.assoc.some((a) => a[1] === d.id && a[3] === c.id));
  const [n] = hs.notes.values();
  assert.deepEqual(n.associations.map((a) => a.types[0].associationTypeId), [202, 214]);
  assert.match(n.properties.hs_note_body, /New sales inquiry via the website form/);
  assert.deepEqual(out.result, { contact_id: c.id, deal_id: d.id, note_id: n.id, deal_reused: false, hubspot_duplicates: [], email_conflict: false });
});

test('existing HubSpot contact found by phone: no new contact; empty fields filled, the team’s values kept', () => {
  const hs = new FakeHubSpot();
  const id = hs.contact({ phone: '+61491570156', firstname: 'Sara (from trade show)', email: '' });
  const out = run(syncItem(), (r) => hs.handle(r));
  assert.equal(out.type, 'done');
  assert.equal(hs.contacts.size, 1);
  const c = hs.contacts.get(id);
  assert.equal(c.properties.firstname, 'Sara (from trade show)');
  assert.equal(c.properties.email, 'sarah@brightdental.example');
  assert.equal(c.properties.intake_contact_id, 'c-uuid-1');
  assert.equal(out.result.contact_id, id);
});

test('two HubSpot contacts match (email on one, phone on another): picks the email one, reports duplicates', () => {
  const hs = new FakeHubSpot();
  const byPhone = hs.contact({ phone: '+61491570156' });
  const byEmail = hs.contact({ email: 'sarah@brightdental.example' });
  const out = run(syncItem(), (r) => hs.handle(r));
  assert.equal(out.result.contact_id, byEmail);
  assert.deepEqual(out.result.hubspot_duplicates.sort(), [byPhone, byEmail].sort());
  assert.match([...hs.notes.values()][0].properties.hs_note_body, /more than one contact/);
});

test('crash after the contact was created: the retry continues from the checkpoint, no second contact or deal', () => {
  const hs = new FakeHubSpot();
  const item = syncItem();
  const first = run(item, (r) => hs.handle(r), { crashAfter: 2 }); // search + create, then "crash"
  assert.equal(first.type, 'crashed');
  assert.equal(hs.contacts.size, 1);
  const second = run(item, (r) => hs.handle(r), { state: first.state });
  assert.equal(second.type, 'done');
  assert.equal(hs.contacts.size, 1);
  assert.equal(hs.deals.size, 1);
  assert.equal(hs.notes.size, 1);
});

test('crash BEFORE the checkpoint (contact created, state lost) + search index lag: no duplicate, retried later', () => {
  const hs = new FakeHubSpot();
  const item = syncItem({ contact: { emails: [] } }); // only a phone: no email conflict to rely on
  run(item, (r) => hs.handle(r), { crashAfter: 2 });
  const created = [...hs.contacts.keys()][0];
  hs.searchLag.add(created); // HubSpot search has not indexed it yet
  const retry = run(item, (r) => hs.handle(r)); // state lost: starts over
  assert.equal(retry.type, 'fail');
  assert.equal(retry.permanent, false);
  assert.equal(hs.contacts.size, 1, 'the unique property blocked a second contact');
  hs.searchLag.clear();
  const later = run(item, (r) => hs.handle(r), { state: retry.state });
  assert.equal(later.type, 'done');
  assert.equal(later.result.contact_id, created);
  assert.equal(hs.contacts.size, 1);
});

test('HubSpot says the email exists (409 on create): uses that contact', () => {
  const hs = new FakeHubSpot();
  const id = hs.contact({ email: 'sarah@brightdental.example' });
  hs.searchLag.add(id);
  const out = run(syncItem(), (r) => hs.handle(r));
  assert.equal(out.type, 'done');
  assert.equal(out.result.contact_id, id);
  assert.equal(hs.contacts.size, 1);
});

test('email belongs to another HubSpot contact: never moved, flagged in the note', () => {
  const hs = new FakeHubSpot();
  const phoneOwner = hs.contact({ phone: '+61491570156', email: '' });
  hs.contact({ email: 'sarah@brightdental.example' });
  hs.searchLag.add(String(Number(phoneOwner) + 1));
  const out = run(syncItem(), (r) => hs.handle(r));
  assert.equal(out.type, 'done');
  assert.equal(out.result.contact_id, phoneOwner);
  assert.equal(hs.contacts.get(phoneOwner).properties.email, '');
  assert.equal(out.result.email_conflict, true);
  assert.match([...hs.notes.values()][0].properties.hs_note_body, /belongs to another HubSpot contact/);
});

test('known HubSpot id deleted in HubSpot (404): searched again and recreated', () => {
  const hs = new FakeHubSpot();
  const out = run(syncItem({ contact: { hubspot_contact_id: '999' } }), (r) => hs.handle(r));
  assert.equal(out.type, 'done');
  assert.equal(hs.contacts.size, 1);
  assert.notEqual(out.result.contact_id, '999');
});

test('known HubSpot id that was merged in HubSpot: follows the surviving contact', () => {
  const hs = new FakeHubSpot();
  const survivor = hs.contact({ email: 'sarah@brightdental.example', intake_contact_id: 'c-uuid-1' });
  const old = hs.contact({});
  hs.contacts.get(old).mergedInto = survivor;
  const out = run(syncItem({ contact: { hubspot_contact_id: old } }), (r) => hs.handle(r));
  assert.equal(out.result.contact_id, survivor);
});

test('the person already has an open deal: reused (note added), no second deal', () => {
  const hs = new FakeHubSpot();
  const cid = hs.contact({ email: 'sarah@brightdental.example' });
  hs.deals.set('500', { id: '500', properties: { dealname: 'Existing', pipeline: 'default', hs_is_closed: 'false' } });
  hs.assoc.push(['deal', '500', 'contact', cid]);
  const out = run(syncItem(), (r) => hs.handle(r));
  assert.equal(out.result.deal_id, '500');
  assert.equal(out.result.deal_reused, true);
  assert.equal(hs.deals.size, 1);
});

test('closed deals are not reused; service requests get no deal', () => {
  const hs = new FakeHubSpot();
  const cid = hs.contact({ email: 'sarah@brightdental.example' });
  hs.deals.set('500', { id: '500', properties: { pipeline: 'default', hs_is_closed: 'true' } });
  hs.assoc.push(['deal', '500', 'contact', cid]);
  assert.notEqual(run(syncItem(), (r) => hs.handle(r)).result.deal_id, '500');
  const hs2 = new FakeHubSpot();
  const out = run(syncItem({ inquiry: { category: 'service' } }), (r) => hs2.handle(r));
  assert.equal(out.result.deal_id, null);
  assert.equal(hs2.deals.size, 0);
  assert.match([...hs2.notes.values()][0].properties.hs_note_body, /service request/);
});

test('errors: 401 permanent (alert), 429/500/network transient (retry), 400 permanent', () => {
  const at = (resp) => run(syncItem(), () => resp);
  assert.deepEqual((({ type, permanent }) => ({ type, permanent }))(at({ statusCode: 401, body: {} })), { type: 'fail', permanent: true });
  assert.equal(at({ statusCode: 401, body: {} }).error.includes('Reconnect'), true);
  assert.equal(at({ statusCode: 429, body: {} }).permanent, false);
  assert.equal(at({ statusCode: 503, body: {} }).permanent, false);
  assert.equal(at({ error: { message: 'ECONNRESET' } }).permanent, false);
  assert.equal(at({ statusCode: 400, body: { message: 'Property values were not valid' } }).permanent, true);
});

test('a request in flight when the run stopped is planned again (its outcome is unknown)', () => {
  const s = step({ item: syncItem(), state: { pending: 'create_contact', searched: true }, response: null });
  assert.equal(s.type, 'request');
  assert.equal(s.state.pending, 'create_contact');
  assert.equal(s.state.steps, 1);
});

// ---------------------------------------------------------------------------
// hubspot_note, slack_notify, reply_draft
// ---------------------------------------------------------------------------

test('follow-up note: on the known contact and deal; not before the contact exists', () => {
  const hs = new FakeHubSpot();
  const item = { ...syncItem({ contact: { hubspot_contact_id: '42' }, inquiry: { hubspot_deal_id: '77' } }), kind: 'hubspot_note',
    payload: { channel: 'whatsapp', summary: 'Also wants after-hours support', message: 'Can you also do after hours?', occurred_at: '2026-12-07T10:00:00Z' } };
  const out = run(item, (r) => hs.handle(r));
  assert.equal(out.type, 'done');
  const [n] = hs.notes.values();
  assert.deepEqual(n.associations.map((a) => a.to.id), ['42', '77']);
  assert.match(n.properties.hs_note_body, /Follow-up message via WhatsApp/);
  const early = step({ item: { ...item, contact: { ...item.contact, hubspot_contact_id: null } }, response: null });
  assert.equal(early.type, 'fail');
  assert.equal(early.permanent, false);
});

test('Slack: posted once with HubSpot links; ok:false errors classified', () => {
  const item = { ...syncItem({ contact: { hubspot_contact_id: '42' }, inquiry: { hubspot_deal_id: '77' } }), kind: 'slack_notify' };
  const sent = [];
  const out = run(item, (r) => { sent.push(r); return { statusCode: 200, body: { ok: true, ts: '1.2' } }; });
  assert.equal(out.type, 'done');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.channel, '#sales-leads');
  assert.match(JSON.stringify(sent[0].body.blocks), /record\/0-1\/42\|Contact in HubSpot/);
  assert.equal(run(item, () => ({ statusCode: 200, body: { ok: false, error: 'channel_not_found' } })).permanent, true);
  assert.equal(run(item, () => ({ statusCode: 200, body: { ok: false, error: 'ratelimited' } })).permanent, false);
});

test('Slack: customer text cannot inject mentions or links', () => {
  const item = { ...syncItem({ inquiry: { message: 'Hi <!channel> <https://evil.example|click>' } }), kind: 'slack_notify' };
  let body;
  run(item, (r) => { body = r.body; return { statusCode: 200, body: { ok: true } }; });
  assert.doesNotMatch(JSON.stringify(body.blocks), /<!channel>/);
  assert.match(JSON.stringify(body.blocks), /&lt;!channel&gt;/);
});

const draftAi = aiResponse({ subject: 'Your IT support quote', body: 'Hi Sarah,\nThanks for reaching out…\nKind regards,\nAcme' });

test('reply draft for an email: AI → reply in the same Gmail thread, with In-Reply-To', () => {
  const cap = captureFromGmail(gmailMessage());
  const item = { ...syncItem({ inquiry: { channel: 'email', subject: 'Quote for 3 clinics' } }), kind: 'reply_draft',
    source_event: { channel: 'email', payload: cap.payload } };
  const reqs = [];
  const out = run(item, (r) => {
    reqs.push(r);
    if (r.service === 'openai') return draftAi;
    if (r.url.endsWith('/messages')) return { statusCode: 200, body: { resultSizeEstimate: 0 } };
    return { statusCode: 200, body: { id: 'r-1', message: { id: 'm1' } } };
  });
  assert.equal(out.type, 'done');
  assert.equal(out.result.draft_id, 'r-1');
  assert.deepEqual(reqs.map((r) => r.service), ['openai', 'gmail', 'gmail']);
  const create = reqs[2].body.message;
  assert.equal(create.threadId, 't-g1');
  const mime = Buffer.from(create.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString();
  assert.match(mime, /^To: sarah@brightdental\.example/m);
  assert.match(mime, /^Subject: Re: Quote for 3 clinics/m);
  assert.match(mime, /^In-Reply-To: <g1@mail\.example>/m);
  const body = Buffer.from(mime.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString();
  assert.match(body, /Hi Sarah/);
});

test('reply draft: an existing draft (found by its Message-ID) is not created again', () => {
  const item = { ...syncItem(), kind: 'reply_draft', source_event: { channel: 'website', payload: {} } };
  let creates = 0;
  const out = run(item, (r) => {
    if (r.service === 'openai') return draftAi;
    if (r.method === 'GET') return { statusCode: 200, body: { messages: [{ id: 'm9' }] } };
    creates += 1;
    return { statusCode: 200, body: { id: 'x' } };
  });
  assert.equal(out.result.draft_id, 'existing:m9');
  assert.equal(creates, 0);
});

test('reply draft for WhatsApp without email: saved as a HubSpot note, nothing is sent', () => {
  const hs = new FakeHubSpot();
  const item = { ...syncItem({ contact: { emails: [], hubspot_contact_id: '42' }, inquiry: { channel: 'whatsapp' } }), kind: 'reply_draft',
    source_event: { channel: 'whatsapp', payload: {} } };
  assert.equal(draftTarget(item).kind, 'hubspot_note');
  const out = run(item, (r) => (r.service === 'openai' ? draftAi : hs.handle(r)));
  assert.equal(out.result.target, 'hubspot_note');
  assert.match([...hs.notes.values()][0].properties.hs_note_body, /Suggested reply/);
});

test('reply draft: unusable AI answer is retried, not sent', () => {
  const item = { ...syncItem(), kind: 'reply_draft', source_event: { channel: 'website', payload: {} } };
  const out = run(item, () => aiResponse({ subject: 'x', body: '' }));
  assert.equal(out.type, 'fail');
  assert.equal(out.permanent, false);
});

test('unknown outbox kind fails permanently', () => {
  assert.equal(step({ item: { kind: 'fax' } }).permanent, true);
});

// The draft must not invent facts about the business (seen in a real run: "We work with many
// clinics in Australia" although the description says nothing of the kind).
test('reply draft prompt: no invented clients, experience, numbers or locations', async () => {
  const { draftRequest } = await import('../src/index.js');
  const req = draftRequest({ inquiry: { category: 'sales', message: 'We run 4 clinics in Brisbane' }, contact: { first_name: 'Sarah' } },
    { business_name: 'Acme', business_description: 'We build automations.' });
  const system = req.messages[0].content;
  assert.match(system, /never claim .*(clients|customers).*(experience).*(numbers).*(locations)/i);
  assert.match(system, /only facts .*business description/i);
});
