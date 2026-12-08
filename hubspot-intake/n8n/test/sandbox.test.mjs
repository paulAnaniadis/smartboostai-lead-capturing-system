// Runs the workflows' Code nodes inside the same sandbox (vm2) the n8n 1.x Code node uses,
// with realistic inputs, chaining nodes the way n8n does. Catches sandbox-only errors
// (e.g. "Operation not allowed on contextified object") before they reach the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { CFG, gmailMessage, aiResponse, classification, waPayload } from '../../core/test/helpers.js';

const require = createRequire(import.meta.url);
const { NodeVM } = require('@n8n/vm2');
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows');
const wf = (file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));

// Like n8n's JavaScriptSandbox: NodeVM without modules, code inside an async function.
// refs: outputs of earlier nodes ($('Name')); input items may carry pairedItem.
async function runCodeNode(workflow, nodeName, items, refs = {}) {
  const node = workflow.nodes.find((n) => n.name === nodeName);
  assert.ok(node, `node ${nodeName}`);
  const wrap = (rows) => {
    const data = rows.map((r) => (r && r.__item ? r.__item : { json: r }));
    return {
      all: () => data, first: () => data[0], item: data[0],
      itemMatching: (i) => data[items[i]?.__item?.pairedItem?.item ?? i],
    };
  };
  const input = wrap(items);
  const context = { $input: input, $: (name) => wrap(refs[name] ?? []), items: input.all() };
  const vm = new NodeVM({ console: 'off', sandbox: context, require: { builtin: [], external: false }, wasm: false });
  const out = await vm.run(`module.exports = async function() {${node.parameters.jsCode}\n}()`, import.meta.dirname);
  return JSON.parse(JSON.stringify(out)).map((i) => i.json);
}
const paired = (json, item) => ({ __item: { json, pairedItem: { item } } });

const unitRow = (over = {}) => ({ raw_event_ids: ['1'], channel: 'email', sender: 'sarah@brightdental.example',
  occurred_at: '2026-12-07T09:00:00Z', attempts: 1, settings: CFG, ...over });

test('Capture email → Prepare capture: Gmail API message → capture arguments', async () => {
  const [out] = await runCodeNode(wf('1-capture-email.json'), 'Prepare capture', [gmailMessage()]);
  assert.equal(out.channel, 'email');
  assert.equal(out.external_id, '<g1@mail.example>');
  assert.equal(out.sender, 'sarah@brightdental.example');
  assert.match(JSON.parse(out.payload_json).text, /0491 570 156/);
});

test('Demo form → Prepare capture: form labels become fields, trigger metadata is dropped', async () => {
  const submission = {
    'Full name': 'Sarah Mitchell', Email: 'Sarah@BrightDental.example', Mobile: '0491 570 156', Company: 'Bright Dental',
    'Current lead volume and bottlenecks': 'About 40 enquiries a week, we lose many after hours.',
  };
  const [a] = await runCodeNode(wf('2b-demo-form.json'), 'Prepare capture', [{ ...submission, submittedAt: '2026-12-08T10:00:00.000Z', formMode: 'production' }]);
  const [b] = await runCodeNode(wf('2b-demo-form.json'), 'Prepare capture', [{ ...submission, submittedAt: '2026-12-08T10:00:05.000Z', formMode: 'production' }]);
  assert.equal(a.channel, 'website');
  assert.equal(a.sender, 'sarah@brightdental.example');
  const payload = JSON.parse(a.payload_json);
  assert.deepEqual(Object.keys(payload.fields), Object.keys(submission));
  assert.equal(a.content_hash, b.content_hash, 'a double click 5 seconds later has the same content');
});

test('Website → Prepare capture: valid and empty forms', async () => {
  const out = await runCodeNode(wf('2-website-form.json'), 'Prepare capture', [
    { body: { name: 'Sarah', email: 'sarah@brightdental.example', message: 'Hi' } }, { body: {} }]);
  assert.equal(out[0].ok, true);
  assert.equal(out[0].sender, 'sarah@brightdental.example');
  assert.equal(out[1].ok, false);
});

test('Process: Prepare → (OpenAI) → Decide, inside the sandbox (libphonenumber included)', async () => {
  const w = wf('3-process.json');
  const unit = unitRow({ payloads: [(await import('../../core/src/capture.js')).captureFromGmail(gmailMessage()).payload] });
  const prepared = await runCodeNode(w, 'Prepare', [unit, {}]);
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].action, 'classify');
  assert.equal(prepared[0].request.model, 'gpt-4.1-mini');
  const decided = await runCodeNode(w, 'Decide', [paired(aiResponse(classification()), 0)], { 'Only classify': prepared });
  assert.equal(decided[0].action, 'ingest');
  assert.deepEqual(decided[0].ids, ['1']);
  const lead = JSON.parse(decided[0].lead_json);
  assert.deepEqual(lead.phones.map((p) => p.e164), ['+61491570156']);
  // An HTTP error output (network) instead of a response
  const failed = await runCodeNode(w, 'Decide', [paired({ error: { message: 'ETIMEDOUT' } }, 0)], { 'Only classify': prepared });
  assert.equal(failed[0].action, 'failed');
});

test('Process: a WhatsApp burst and an automated email', async () => {
  const w = wf('3-process.json');
  const wa = unitRow({ raw_event_ids: ['5', '6'], channel: 'whatsapp', sender: '61491570156',
    payloads: [waPayload('Hi'), waPayload('quote for 2 clinics?', { id: 'wamid.2' })] });
  const auto = unitRow({ raw_event_ids: ['7'], payloads: [{ headers: { from: 'noreply@shop.example' }, extra_headers: {}, text: 'Your order' }], sender: 'noreply@shop.example' });
  const out = await runCodeNode(w, 'Prepare', [wa, auto]);
  assert.equal(out[0].action, 'classify');
  assert.match(out[0].request.messages[1].content, /Hi\nquote for 2 clinics\?/);
  assert.equal(out[1].action, 'ignore');
});

test('Deliver: Start → Step → Only hubspot → Attach response → Step (the loop), in the sandbox', async () => {
  const w = wf('4-deliver.json');
  const item = { outbox_id: '9', kind: 'hubspot_sync', state: {}, settings: CFG, flags: [],
    inquiry: { id: 7, channel: 'website', category: 'sales', priority: 'high', summary: 'Quote', interest: 'IT', message: 'Hi', first_seen_at: '2026-12-07T09:00:00Z' },
    contact: { id: 'c1', first_name: 'Sarah', emails: ['sarah@brightdental.example'], phones: ['+61491570156'], hubspot_contact_id: null } };
  const started = await runCodeNode(w, 'Start', [{ outbox_id: '9', item }]);
  const s1 = await runCodeNode(w, 'Step', started);
  assert.equal(s1[0].type, 'request');
  assert.equal(s1[0].request.url, 'https://api.hubapi.com/crm/v3/objects/contacts/search');
  const routed = await runCodeNode(w, 'Only hubspot', s1);
  assert.equal(routed.length, 1);
  assert.equal((await runCodeNode(w, 'Only slack', s1)).length, 0);
  const attached = await runCodeNode(w, 'Attach hubspot response', [paired({ statusCode: 200, body: { results: [] } }, 0)], { 'Only hubspot': routed });
  assert.equal(attached[0].state.pending, 'search_contact');
  const s2 = await runCodeNode(w, 'Step', attached);
  assert.equal(s2[0].request.method, 'POST');
  assert.equal(s2[0].request.url, 'https://api.hubapi.com/crm/v3/objects/contacts');
  assert.equal(s2[0].request.body.properties.intake_contact_id, 'c1');
});

test('Deliver: done and failed are routed', async () => {
  const w = wf('4-deliver.json');
  const rows = [{ type: 'done', result: {} }, { type: 'fail', error: 'x', permanent: true }, { type: 'request', request: { service: 'gmail' } }];
  assert.equal((await runCodeNode(w, 'Only done', rows)).length, 1);
  assert.equal((await runCodeNode(w, 'Only failed', rows)).length, 1);
  assert.equal((await runCodeNode(w, 'Only gmail', rows)).length, 1);
  const alerts = await runCodeNode(w, 'Needs an alert?', [{ result: { alert: true }, error: 'HubSpot: credentials rejected (401)', kind: 'hubspot_sync' }, { result: { alert: false } }]);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /retry_outbox/);
});

test('Monitor: health report → alerts', async () => {
  const out = await runCodeNode(wf('5-monitor.json'), 'Build alerts', [{ health: { dead_raw_events: 2, dead_deliveries: [{ id: 3, kind: 'slack_notify', error: 'slack: channel_not_found' }], stuck_raw_events: 0, stuck_deliveries: 0, waiting_for_human: [], silent_channels: [{ channel: 'email', max_silence: '24 hours', last_received_at: null }] } }]);
  assert.deepEqual(out.map((a) => a.key), ['dead_raw:2', 'dead_outbox:3', 'silent:email']);
});

test('Alerts go to the alert channel from the settings, or the default when the database is down', async () => {
  const out = await runCodeNode(wf('0-errors.json'), 'Only new alerts', [{ send: true, text: 'boom', cfg: { slack: { alert_channel: '#ops' } } }, {}],
    { Format: [{ text: 'fallback text' }] });
  assert.equal(out[0].request.body.channel, '#ops');
  assert.equal(out[1].request.body.channel, '#automation-alerts');
  assert.match(out[1].request.body.text, /fallback text/);
});
