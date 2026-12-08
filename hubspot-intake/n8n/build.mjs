// Generates the Lead Intake n8n workflows (hubspot-intake/n8n/workflows/*.json) for import.
// intake-core is bundled into the Code nodes that need it, so the n8n server needs no change.
//
//   node hubspot-intake/n8n/build.mjs
//
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { wrapForSandbox } from '../../scripts/build-n8n.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'workflows');
const BUNDLE_PATH = join(here, 'build', 'intake-core.bundle.js');

// Credentials: ids are placeholders; n8n asks you to pick the real credential after import.
const CRED = {
  pg: { postgres: { id: 'REPLACE_POSTGRES', name: 'Intake Postgres' } },
  gmail: { gmailOAuth2: { id: 'REPLACE_GMAIL', name: 'Intake Gmail' } },
  hubspot: { hubspotAppToken: { id: 'REPLACE_HUBSPOT', name: 'Intake HubSpot' } },
  openai: { openAiApi: { id: 'REPLACE_OPENAI', name: 'Intake OpenAI' } },
  slack: { slackApi: { id: 'REPLACE_SLACK', name: 'Intake Slack' } },
  webhook: { httpHeaderAuth: { id: 'REPLACE_WEBHOOK', name: 'Intake website secret' } },
};
const CRED_TYPE = { hubspot: 'hubspotAppToken', openai: 'openAiApi', gmail: 'gmailOAuth2', slack: 'slackApi' };
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

// ---------------------------------------------------------------------------
// Node helpers (same conventions as scripts/build-n8n.mjs)
// ---------------------------------------------------------------------------

const uuid = (seed) => {
  const h = createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

function workflow(name, buildFn) {
  const nodes = [];
  const connections = {};
  const api = {
    add(nodeName, type, typeVersion, parameters, extra = {}) {
      const { at = [0, 0], ...rest } = extra;
      nodes.push({ id: uuid(`${name}/${nodeName}`), name: nodeName, type, typeVersion, position: at, parameters, ...rest });
      return nodeName;
    },
    link(from, to, output = 0) {
      connections[from] ??= { main: [] };
      while (connections[from].main.length <= output) connections[from].main.push([]);
      connections[from].main[output].push({ node: to, type: 'main', index: 0 });
    },
    chain(...names) {
      for (let i = 0; i < names.length - 1; i++) api.link(names[i], names[i + 1]);
    },
  };
  buildFn(api);
  return {
    name,
    nodes,
    connections,
    settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all', errorWorkflow: '' },
    pinData: {},
    active: false,
  };
}

const col = (i) => i * 240;
const scheduleMinutes = (m) => ['n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'minutes', minutesInterval: m }] } }];
const scheduleDaily = (hour, minute) => ['n8n-nodes-base.scheduleTrigger', 1.2, {
  rule: { interval: [{ field: 'days', daysInterval: 1, triggerAtHour: hour, triggerAtMinute: minute }] } }];
const code = (jsCode) => ['n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode }];

// Postgres with $1, $2 … parameters. queryBatching=independently: each item in its own
// transaction (one failure does not roll back the others). Every parameter goes through
// "?? null": n8n drops undefined values and would shift the $N.
const pg = (query, params) => ['n8n-nodes-base.postgres', 2.6, {
  operation: 'executeQuery',
  query,
  options: { queryBatching: 'independently', ...(params ? { queryReplacement: `={{ ${params} }}` } : {}) },
}];
const p = (...exprs) => `[${exprs.map((e) => `${e} ?? null`).join(', ')}]`;

// Generic HTTP call described by $json.request ({method, url, qs, body}), with a predefined
// credential. Full response and never-throw: the Code node after it decides what a status means.
// «Send Query» and «Send Body» must be plain true/false: n8n decides which fields exist from them
// before evaluating expressions, so an expression there drops the query or the body. GET requests
// therefore go to a separate node without body (withBody: false).
const apiCall = (service, { timeout = 30000, withBody = true } = {}) => ['n8n-nodes-base.httpRequest', 4.2, {
  method: '={{ $json.request.method }}',
  url: '={{ $json.request.url }}',
  authentication: 'predefinedCredentialType',
  nodeCredentialType: CRED_TYPE[service],
  sendQuery: true,
  specifyQuery: 'json',
  jsonQuery: '={{ JSON.stringify($json.request.qs || {}) }}',
  sendBody: withBody,
  ...(withBody ? { specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.request.body || {}) }}' } : {}),
  options: {
    timeout,
    response: { response: { fullResponse: true, neverError: true, responseFormat: 'json' } },
  },
}];
const HTTP_EXTRA = { onError: 'continueRegularOutput', retryOnFail: false };

// ---------------------------------------------------------------------------
// Code node bodies
// ---------------------------------------------------------------------------

const BUNDLE_MARK = '/* @intake-core-bundle */';
const withCore = (body) => `${BUNDLE_MARK}\n${body}`;

// Pairs the output of an HTTP node with the item that produced it. itemMatching follows n8n's
// pairedItem chain (also inside the Deliver loop); the index is the fallback.
const PAIR = (src) => `const src = $('${src}').all();
const pair = (item, i) => {
  try { const m = $('${src}').itemMatching(i); if (m && m.json) return m.json; } catch (e) { /* fall back to the index */ }
  return src[item.pairedItem?.item ?? i]?.json;
};`;

// Raw event ids travel as a JSON string (n8n can mangle array parameters) and become bigint[] here.
const IDS = (n) => `array(select x::bigint from jsonb_array_elements_text($${n}::jsonb) x)`;

// The full response of the HTTP node, or the error it produced (onError: continue).
const RESPONSE = `const responseOf = (j) => (j && j.statusCode != null)
  ? { statusCode: j.statusCode, body: j.body }
  : { error: j && j.error ? (j.error.message || j.error.description || j.error) : 'no response' };`;

// Adds an "alert to Slack" tail: items with {key, text} → once per hour per key → Slack.
function alertTail(w, from, x, y, prefix = 'Alert') {
  const should = w.add(`${prefix}: not sent recently?`, ...pg(
    "select $1::text as key, $2::text as text, intake.ops_alert_should_send($1, interval '1 hour') as send, intake.ops_config() as cfg",
    p('$json.key', '$json.text')), { credentials: CRED.pg, at: [x, y] });
  const only = w.add(`${prefix}: only new`, ...code(`return $input.all().filter((i) => i.json.send === true)
  .map((i) => ({ json: { request: { method: 'POST', url: 'https://slack.com/api/chat.postMessage',
    body: { channel: (i.json.cfg && i.json.cfg.slack && i.json.cfg.slack.alert_channel) || '#automation-alerts',
            text: '⚠️ Lead Intake: ' + i.json.text, unfurl_links: false } } } }));`), { at: [x + 240, y] });
  const send = w.add(`${prefix}: Slack`, ...apiCall('slack'), { credentials: CRED.slack, ...HTTP_EXTRA, at: [x + 480, y] });
  w.chain(from, should, only, send);
}

// ---------------------------------------------------------------------------
// 0 Errors: any workflow that crashes → Slack alert (also works when the database is down)
// ---------------------------------------------------------------------------

const errors = workflow('Intake · 0 Errors', (w) => {
  const t = w.add('On workflow error', 'n8n-nodes-base.errorTrigger', 1, {}, { at: [0, 0] });
  const fmt = w.add('Format', ...code(`const e = $('On workflow error').first().json;
const wf = (e.workflow && e.workflow.name) || 'unknown workflow';
const node = (e.execution && e.execution.lastNodeExecuted) || 'unknown node';
const msg = (e.execution && e.execution.error && e.execution.error.message) || (e.trigger && e.trigger.error && e.trigger.error.message) || 'unknown error';
return [{ json: { key: 'n8n_error:' + wf + ':' + node,
  text: 'Workflow "' + wf + '" failed at "' + node + '": ' + msg + ' (execution ' + ((e.execution && (e.execution.url || e.execution.id)) || '-') + ')' } }];`), { at: [col(1), 0] });
  const should = w.add('Not sent recently?', ...pg(
    "select $1::text as key, $2::text as text, intake.ops_alert_should_send($1, interval '1 hour') as send, intake.ops_config() as cfg",
    p('$json.key', '$json.text')), { credentials: CRED.pg, onError: 'continueRegularOutput', at: [col(2), 0] });
  const only = w.add('Only new alerts', ...code(`// If the database does not answer, send anyway (to the default channel).
const f = $('Format').first().json;
return $input.all().filter((i) => i.json.send !== false).map((i) => ({ json: { request: {
  method: 'POST', url: 'https://slack.com/api/chat.postMessage',
  body: { channel: (i.json.cfg && i.json.cfg.slack && i.json.cfg.slack.alert_channel) || '#automation-alerts',
          text: '⚠️ Lead Intake: ' + (i.json.text || f.text), unfurl_links: false } } } }));`), { at: [col(3), 0] });
  const send = w.add('Slack alert', ...apiCall('slack'), { credentials: CRED.slack, ...HTTP_EXTRA, at: [col(4), 0] });
  w.chain(t, fmt, should, only, send);
});

// ---------------------------------------------------------------------------
// 1 Capture email (Gmail): every minute, store new mail, then label it
// ---------------------------------------------------------------------------

const GMAIL_RETRY = { retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 };
const gmailHttp = (method, url, extra = {}, options = {}) => ['n8n-nodes-base.httpRequest', 4.2, {
  method, url, authentication: 'predefinedCredentialType', nodeCredentialType: 'gmailOAuth2', ...extra, options }];

const captureEmail = workflow('Intake · 1 Capture email', (w) => {
  const t = w.add('Every minute', ...scheduleMinutes(1), { at: [0, 0] });
  const cfg = w.add('Config', ...code(`// SETTINGS
// label_name: Gmail label added to every stored email (create it in Gmail first)
// query:      which emails to look at (Gmail search syntax)
return [{ json: {
  label_name: 'intake-captured',
  query: 'in:inbox -label:intake-captured -in:chats newer_than:7d',
} }];`), { at: [col(1), 0] });
  const labels = w.add('Get labels', ...gmailHttp('GET', `${GMAIL_API}/labels`), { credentials: CRED.gmail, ...GMAIL_RETRY, at: [col(2), 0] });
  const findLabel = w.add('Find label', ...code(`const name = $('Config').first().json.label_name;
const label = ($input.first().json.labels || []).find((l) => l.name === name);
if (!label) throw new Error('Gmail label "' + name + '" is missing. Create it in Gmail (see the setup guide).');
return [{ json: { label_id: label.id } }];`), { at: [col(3), 0] });
  const list = w.add('List new emails', ...gmailHttp('GET', `${GMAIL_API}/messages`, {
    sendQuery: true,
    queryParameters: { parameters: [{ name: 'q', value: "={{ $('Config').first().json.query }}" }, { name: 'maxResults', value: '50' }] },
  }), { credentials: CRED.gmail, ...GMAIL_RETRY, at: [col(4), 0] });
  const split = w.add('Split messages', ...code(`return ($input.first().json.messages || []).map((m) => ({ json: { id: m.id } }));`), { at: [col(5), 0] });
  const get = w.add('Get email', ...gmailHttp('GET', `=${GMAIL_API}/messages/{{ $json.id }}`, {
    sendQuery: true, queryParameters: { parameters: [{ name: 'format', value: 'full' }] },
  }, { batching: { batch: { batchSize: 5, batchInterval: 1000 } } }), { credentials: CRED.gmail, ...GMAIL_RETRY, at: [col(6), 0] });
  const prep = w.add('Prepare capture', ...code(withCore(`return $input.all().map((item) => {
  const a = IntakeCore.captureFromGmail(item.json);
  return { json: { channel: a.channel, external_id: a.external_id, sender: a.sender, occurred_at: a.occurred_at,
    payload_json: JSON.stringify(a.payload), gmail_id: a.payload.gmail_id } };
});`)), { at: [col(7), 0] });
  const save = w.add('Save raw event', ...pg(
    'select raw_event_id, created, $6::text as gmail_id from intake.capture_raw_event($1, $2, $3, $4::timestamptz, $5::jsonb, null)',
    p('$json.channel', '$json.external_id', '$json.sender', '$json.occurred_at', '$json.payload_json', '$json.gmail_id')),
  { credentials: CRED.pg, at: [col(8), 0] });
  // Only emails that are safely stored get the label; the rest are picked up next minute.
  const collect = w.add('Collect stored ids', ...code(`const ids = [...new Set($input.all().filter((i) => i.json.raw_event_id).map((i) => i.json.gmail_id).filter(Boolean))];
return ids.length ? [{ json: { ids } }] : [];`), { at: [col(9), 0] });
  const label = w.add('Label as captured', ...gmailHttp('POST', `${GMAIL_API}/messages/batchModify`, {
    sendBody: true, specifyBody: 'json',
    jsonBody: "={{ JSON.stringify({ ids: $json.ids, addLabelIds: [$('Find label').first().json.label_id] }) }}",
  }, { response: { response: { responseFormat: 'text' } } }), { credentials: CRED.gmail, ...GMAIL_RETRY, at: [col(10), 0] });
  w.chain(t, cfg, labels, findLabel, list, split, get, prep, save, collect, label);
});

// ---------------------------------------------------------------------------
// 2 Website form: webhook → store → 200 (only after it is stored)
// ---------------------------------------------------------------------------

const website = workflow('Intake · 2 Website form', (w) => {
  const hook = w.add('Website form webhook', 'n8n-nodes-base.webhook', 2, {
    httpMethod: 'POST',
    path: 'intake-website',
    authentication: 'headerAuth',
    responseMode: 'responseNode',
    options: { rawBody: false },
  }, { credentials: CRED.webhook, webhookId: uuid('intake-website-webhook'), at: [0, 0] });
  const prep = w.add('Prepare capture', ...code(withCore(`return $input.all().map((item) => {
  try {
    const a = IntakeCore.captureFromWebsite(item.json.body, new Date().toISOString());
    return { json: { ok: true, channel: a.channel, external_id: a.external_id, sender: a.sender, occurred_at: a.occurred_at,
      payload_json: JSON.stringify(a.payload), content_hash: a.content_hash } };
  } catch (err) {
    return { json: { ok: false, error: String(err && err.message || err) } };
  }
});`)), { at: [col(1), 0] });
  const valid = w.add('Only valid', ...code(`return $input.all().filter((i) => i.json.ok);`), { at: [col(2), -120] });
  const invalid = w.add('Only invalid', ...code(`return $input.all().filter((i) => !i.json.ok);`), { at: [col(2), 120] });
  const save = w.add('Save raw event', ...pg(
    'select raw_event_id, created from intake.capture_raw_event($1, $2, $3, $4::timestamptz, $5::jsonb, $6)',
    p('$json.channel', '$json.external_id', '$json.sender', '$json.occurred_at', '$json.payload_json', '$json.content_hash')),
  { credentials: CRED.pg, onError: 'continueErrorOutput', at: [col(3), -120] });
  const ok = w.add('Respond 200', 'n8n-nodes-base.respondToWebhook', 1.1, {
    respondWith: 'json', responseBody: '={{ JSON.stringify({ ok: true, duplicate: !$json.created }) }}', options: { responseCode: 200 },
  }, { at: [col(4), -200] });
  const fail = w.add('Respond 500', 'n8n-nodes-base.respondToWebhook', 1.1, {
    respondWith: 'json', responseBody: '={{ JSON.stringify({ ok: false, error: "temporarily unavailable, please retry" }) }}', options: { responseCode: 500 },
  }, { at: [col(4), -40] });
  const bad = w.add('Respond 400', 'n8n-nodes-base.respondToWebhook', 1.1, {
    respondWith: 'json', responseBody: '={{ JSON.stringify({ ok: false, error: $json.error }) }}', options: { responseCode: 400 },
  }, { at: [col(3), 120] });
  const alert = w.add('Storage failed: alert', ...code(`return [{ json: { key: 'website_capture_failed', text: 'A website form could not be stored (the form got HTTP 500 and was asked to retry): ' + JSON.stringify($input.first().json.error || $input.first().json).slice(0, 300) } }];`), { at: [col(5), -40] });
  w.chain(hook, prep);
  w.link(prep, valid);
  w.link(prep, invalid);
  w.link(valid, save);
  w.link(save, ok, 0);
  w.link(save, fail, 1);
  w.link(fail, alert);
  w.link(invalid, bad);
  alertTail(w, alert, col(6), -40);
});

// ---------------------------------------------------------------------------
// 2b Demo form: an n8n-hosted form (no website needed) → the same capture as the website webhook.
// Public URL without a secret: for demos only, deactivate it afterwards.
// The form thanks the visitor on receipt; if storing fails, the workflow fails → «Intake · 0 Errors» → Slack.
// ---------------------------------------------------------------------------

const demoForm = workflow('Intake · 2b Demo form', (w) => {
  const form = w.add('Demo contact form', 'n8n-nodes-base.formTrigger', 2.2, {
    formTitle: 'Talk to us',
    formDescription: 'Tell us about your business and we will get back to you shortly.',
    formFields: { values: [
      { fieldLabel: 'Full name', requiredField: true },
      { fieldLabel: 'Email', fieldType: 'email', requiredField: true },
      { fieldLabel: 'Mobile' },
      { fieldLabel: 'Company' },
      { fieldLabel: 'Current lead volume and bottlenecks', fieldType: 'textarea', requiredField: true },
    ] },
    responseMode: 'onReceived',
    options: { path: 'intake-demo-form', respondWithOptions: { values: { formSubmittedText: 'Thank you! We will get back to you shortly.' } } },
  }, { webhookId: uuid('intake-demo-form'), at: [0, 0] });
  const prep = w.add('Prepare capture', ...code(withCore(`// The form trigger adds submittedAt and formMode: not part of what the person wrote.
return $input.all().map((item) => {
  const fields = {};
  for (const [k, v] of Object.entries(item.json)) if (k !== 'submittedAt' && k !== 'formMode') fields[k] = v;
  const a = IntakeCore.captureFromWebsite(fields, new Date().toISOString());
  return { json: { channel: a.channel, external_id: a.external_id, sender: a.sender, occurred_at: a.occurred_at,
    payload_json: JSON.stringify(a.payload), content_hash: a.content_hash } };
});`)), { at: [col(1), 0] });
  const save = w.add('Save raw event', ...pg(
    'select raw_event_id, created from intake.capture_raw_event($1, $2, $3, $4::timestamptz, $5::jsonb, $6)',
    p('$json.channel', '$json.external_id', '$json.sender', '$json.occurred_at', '$json.payload_json', '$json.content_hash')),
  { credentials: CRED.pg, at: [col(2), 0] });
  w.chain(form, prep, save);
});

// ---------------------------------------------------------------------------
// 3 Process: claim → (AI) → ingest | review | ignore | failed
// ---------------------------------------------------------------------------

const processWf = workflow('Intake · 3 Process', (w) => {
  const t = w.add('Every minute', ...scheduleMinutes(1), { at: [0, 0] });
  const claim = w.add('Claim messages', ...pg("select * from intake.claim_units(20, interval '5 minutes')"),
    { credentials: CRED.pg, alwaysOutputData: true, at: [col(1), 0] });
  const prep = w.add('Prepare', ...code(withCore(`// For each message (or WhatsApp burst): automated → ignore, otherwise the OpenAI request.
const out = [];
for (const item of $input.all()) {
  const u = item.json;
  if (!u.raw_event_ids) continue; // nothing waiting
  try {
    const d = IntakeCore.prepareUnit(u);
    out.push({ json: { unit: u, ids: u.raw_event_ids, action: d.action, request: d.request || null,
      note: d.reason || d.note || null, kind: d.kind || null } });
  } catch (err) {
    out.push({ json: { unit: u, ids: u.raw_event_ids, action: 'failed', note: 'prepare: ' + String(err && err.stack || err) } });
  }
}
return out;`)), { at: [col(2), 0] });
  const only = (name, actions, at) => w.add(name, ...code(`return $input.all().filter((i) => ${JSON.stringify(actions)}.includes(i.json.action));`), { at });
  const onlyClassify = only('Only classify', ['classify'], [col(3), -200]);
  const ai = w.add('OpenAI classify', 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST', url: 'https://api.openai.com/v1/chat/completions',
    authentication: 'predefinedCredentialType', nodeCredentialType: 'openAiApi',
    sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.request) }}',
    options: { timeout: 60000, batching: { batch: { batchSize: 5, batchInterval: 500 } },
      response: { response: { fullResponse: true, neverError: true, responseFormat: 'json' } } },
  }, { credentials: CRED.openai, ...HTTP_EXTRA, at: [col(4), -200] });
  const after = w.add('Decide', ...code(withCore(`${PAIR('Only classify')}
${RESPONSE}
return $input.all().map((item, i) => {
  const s = pair(item, i);
  try {
    const d = IntakeCore.afterClassification(s.unit, responseOf(item.json));
    return { json: { ids: s.ids, action: d.action, kind: d.kind || null, note: d.note || d.reason || null, alert: !!d.alert,
      lead_json: d.lead ? JSON.stringify(d.lead) : null,
      classification_json: d.classification ? JSON.stringify(d.classification) : null } };
  } catch (err) {
    return { json: { ids: s.ids, action: 'failed', alert: true, note: 'decide: ' + String(err && err.stack || err) } };
  }
});`)), { at: [col(5), -200] });

  const routes = {};
  for (const [a, y] of [['ingest', -360], ['review', -120], ['ignore', 80], ['failed', 280]]) {
    routes[a] = only(`Route ${a}`, [a], [col(6), y]);
    w.link(after, routes[a]);
    if (a !== 'ingest') w.link(prep, routes[a]);
  }
  const ingest = w.add('Ingest lead', ...pg(`select $1::text as ids, intake.ingest_lead(${IDS(1)}, $2::jsonb, $3::jsonb) as result`,
    p('JSON.stringify($json.ids)', '$json.lead_json', '$json.classification_json')), { credentials: CRED.pg, onError: 'continueErrorOutput', at: [col(7), -360] });
  const ingestErr = w.add('Ingest error', ...code(`// Database error while ingesting: retried with backoff, alert after the last attempt.
const src = $('Route ingest').all();
return $input.all().map((item, i) => ({ json: { ids: src[item.pairedItem?.item ?? i]?.json.ids, action: 'failed', alert: false,
  note: 'ingest_lead: ' + (item.json.error?.message || JSON.stringify(item.json.error ?? item.json)).slice(0, 1000) } }));`), { at: [col(8), -260] });
  const review = w.add('Mark review', ...pg(`select intake.mark_review(${IDS(1)}, $2, $3, $4::jsonb)`,
    p('JSON.stringify($json.ids)', '$json.kind', '$json.note', '$json.classification_json')), { credentials: CRED.pg, at: [col(7), -120] });
  const ignore = w.add('Mark ignored', ...pg(`select intake.mark_ignored(${IDS(1)}, $2, $3::jsonb)`,
    p('JSON.stringify($json.ids)', '$json.note', '$json.classification_json')), { credentials: CRED.pg, at: [col(7), 80] });
  const failed = w.add('Mark failed', ...pg(`select intake.mark_failed(${IDS(1)}, $2) as result, $3::boolean as alert_now, $2 as note`,
    p('JSON.stringify($json.ids)', '$json.note', '$json.alert')), { credentials: CRED.pg, at: [col(9), 280] });
  const toAlert = w.add('Needs an alert?', ...code(`return $input.all().filter((i) => i.json.alert_now || (i.json.result && i.json.result.alert))
  .map((i) => ({ json: { key: 'process:' + String(i.json.note).slice(0, 60),
    text: (i.json.result && i.json.result.status === 'dead' ? 'A message failed 5 times and stopped: ' : 'Processing problem (messages are kept and retried): ') + String(i.json.note).slice(0, 500) } }));`), { at: [col(10), 280] });

  w.chain(t, claim, prep);
  w.link(prep, onlyClassify);
  w.chain(onlyClassify, ai, after);
  w.link(routes.ingest, ingest);
  w.link(ingest, ingestErr, 1);
  w.link(ingestErr, failed);
  w.link(routes.review, review);
  w.link(routes.ignore, ignore);
  w.link(routes.failed, failed);
  w.link(failed, toAlert);
  alertTail(w, toAlert, col(11), 280);
});

// ---------------------------------------------------------------------------
// 4 Deliver: outbox → step loop (HubSpot, OpenAI, Gmail, Slack) → complete | failed
// ---------------------------------------------------------------------------

const deliver = workflow('Intake · 4 Deliver', (w) => {
  const t = w.add('Every minute', ...scheduleMinutes(1), { at: [0, 0] });
  const claim = w.add('Claim deliveries', ...pg("select * from intake.claim_outbox(10, interval '5 minutes')"),
    { credentials: CRED.pg, alwaysOutputData: true, at: [col(1), 0] });
  const start = w.add('Start', ...code(`return $input.all().filter((i) => i.json.outbox_id)
  .map((i) => ({ json: { item: i.json.item, state: i.json.item.state || {}, response: null } }));`), { at: [col(2), 0] });
  const stepNode = w.add('Step', ...code(withCore(`// Given the saved state and the last response: the next request, or done, or failed.
return $input.all().map((i) => {
  const out = IntakeCore.step({ item: i.json.item, state: i.json.state, response: i.json.response });
  return { json: { item: i.json.item, ...out } };
});`)), { at: [col(3), 0] });

  // One lane per service; HubSpot and Gmail also read (GET), which goes to a lane without body.
  const lanes = [
    ['hubspot', false, -580], ['hubspot', true, -420], ['openai', false, -260],
    ['gmail', false, -100], ['gmail', true, 60], ['slack', false, 220],
  ];
  for (const [s, get, y] of lanes) {
    const suffix = get ? ' GET' : '';
    const test = get ? "i.json.request.method === 'GET'" : "i.json.request.method !== 'GET'";
    const route = w.add(`Only ${s}${suffix}`, ...code(`return $input.all().filter((i) => i.json.type === 'request' && i.json.request.service === '${s}' && ${test});`), { at: [col(4), y] });
    const call = w.add(`Call ${s}${suffix}`, ...apiCall(s, { timeout: s === 'openai' ? 60000 : 30000, withBody: !get }), { credentials: CRED[s], ...HTTP_EXTRA, at: [col(5), y] });
    const attach = w.add(`Attach ${s}${suffix} response`, ...code(`${PAIR(`Only ${s}${suffix}`)}
${RESPONSE}
return $input.all().map((item, i) => { const s = pair(item, i);
  return { json: { item: s.item, state: s.state, response: responseOf(item.json) } }; });`), { at: [col(6), y] });
    w.link(stepNode, route);
    w.chain(route, call, attach);
    w.link(attach, `Save checkpoint`);
  }
  // Checkpoint after every response; the query returns the item so the loop can continue.
  w.add('Save checkpoint', ...pg('select $1::jsonb as carry, intake.save_outbox_progress($2, $3::jsonb)',
    p('JSON.stringify($json)', '$json.item.outbox_id', 'JSON.stringify($json.state)')), { credentials: CRED.pg, at: [col(7), -180] });
  const unwrap = w.add('Continue', ...code(`return $input.all().map((i) => ({ json: i.json.carry }));`), { at: [col(8), -180] });
  w.link('Save checkpoint', unwrap);
  w.link(unwrap, stepNode);

  const onlyDone = w.add('Only done', ...code(`return $input.all().filter((i) => i.json.type === 'done');`), { at: [col(4), 400] });
  const complete = w.add('Complete', ...pg('select intake.complete_outbox($1, $2::jsonb) as result',
    p('$json.item.outbox_id', 'JSON.stringify($json.result || {})')), { credentials: CRED.pg, at: [col(5), 400] });
  const onlyFail = w.add('Only failed', ...code(`return $input.all().filter((i) => i.json.type === 'fail');`), { at: [col(4), 560] });
  const failed = w.add('Mark failed', ...pg(
    'select intake.save_outbox_progress($1, $4::jsonb), intake.mark_outbox_failed($1, $2, $3) as result, $2 as error, $5 as kind',
    p('$json.item.outbox_id', '$json.error', '$json.permanent', 'JSON.stringify($json.state)', '$json.item.kind')), { credentials: CRED.pg, at: [col(5), 560] });
  const toAlert = w.add('Needs an alert?', ...code(`return $input.all().filter((i) => i.json.result && i.json.result.alert)
  .map((i) => ({ json: { key: 'deliver:' + i.json.kind + ':' + String(i.json.error).slice(0, 60),
    text: 'Delivery (' + i.json.kind + ') stopped: ' + String(i.json.error).slice(0, 500) + ' — fix the cause, then run select intake.retry_outbox(<id>).' } }));`), { at: [col(6), 560] });
  w.chain(t, claim, start, stepNode);
  w.link(stepNode, onlyDone);
  w.link(stepNode, onlyFail);
  w.link(onlyDone, complete);
  w.link(onlyFail, failed);
  w.link(failed, toAlert);
  alertTail(w, toAlert, col(7), 560);
});

// ---------------------------------------------------------------------------
// 5 Monitor: every 15 minutes, problems → Slack (each at most once a day); nightly retention
// ---------------------------------------------------------------------------

const monitor = workflow('Intake · 5 Monitor', (w) => {
  const t = w.add('Every 15 minutes', ...scheduleMinutes(15), { at: [0, 0] });
  const health = w.add('Health report', ...pg('select intake.health_report() as health'), { credentials: CRED.pg, at: [col(1), 0] });
  const build = w.add('Build alerts', ...code(withCore(`return IntakeCore.buildOpsAlerts($input.first().json.health).map((a) => ({ json: a }));`)), { at: [col(2), 0] });
  const should = w.add('Not sent today?', ...pg(
    "select $1::text as key, $2::text as text, intake.ops_alert_should_send($1, interval '1 day') as send, intake.ops_config() as cfg",
    p('$json.key', '$json.text')), { credentials: CRED.pg, at: [col(3), 0] });
  const only = w.add('Only new', ...code(`return $input.all().filter((i) => i.json.send === true)
  .map((i) => ({ json: { request: { method: 'POST', url: 'https://slack.com/api/chat.postMessage',
    body: { channel: (i.json.cfg && i.json.cfg.slack && i.json.cfg.slack.alert_channel) || '#automation-alerts',
            text: '⚠️ Lead Intake: ' + i.json.text, unfurl_links: false } } } }));`), { at: [col(4), 0] });
  const send = w.add('Slack alert', ...apiCall('slack'), { credentials: CRED.slack, ...HTTP_EXTRA, at: [col(5), 0] });
  w.chain(t, health, build, should, only, send);
  const nightly = w.add('Every night 03:20', ...scheduleDaily(3, 20), { at: [0, 220] });
  const purge = w.add('Purge old content', ...pg('select intake.purge_old_payloads() as purged'), { credentials: CRED.pg, at: [col(1), 220] });
  w.link(nightly, purge);
});

// ---------------------------------------------------------------------------
// Write, with the bundle inside the Code nodes
// ---------------------------------------------------------------------------

export async function buildBundle() {
  await build({
    entryPoints: [join(here, '..', 'core', 'src', 'index.js')],
    bundle: true, format: 'iife', globalName: 'IntakeCore', platform: 'neutral', mainFields: ['module', 'main'],
    target: 'es2020', minify: true, legalComments: 'none', outfile: BUNDLE_PATH,
  });
  return BUNDLE_PATH;
}

export const WORKFLOWS = {
  '0-errors': errors, '1-capture-email': captureEmail, '2-website-form': website, '2b-demo-form': demoForm,
  '3-process': processWf, '4-deliver': deliver, '5-monitor': monitor,
};

export async function buildWorkflows() {
  const bundle = readFileSync(await buildBundle(), 'utf8');
  // wrapForSandbox names the global LeadCore; here it is IntakeCore.
  const wrapped = wrapForSandbox(bundle.replace(/\bvar IntakeCore\b/, 'var LeadCore')).replace(/^const LeadCore =/, 'const IntakeCore =');
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [file, wf] of Object.entries(WORKFLOWS)) {
    const built = structuredClone(wf);
    for (const n of built.nodes) {
      const js = n.parameters?.jsCode;
      if (js?.startsWith(BUNDLE_MARK)) {
        n.parameters.jsCode = `// intake-core (generated by hubspot-intake/n8n/build.mjs, do not edit by hand)\n${wrapped}\n// ---- end of intake-core ----\n\n${js.slice(BUNDLE_MARK.length + 1)}`;
      }
    }
    const path = join(outDir, `${file}.json`);
    writeFileSync(path, `${JSON.stringify(built, null, 2)}\n`);
    written.push(path);
  }
  return written;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const f of await buildWorkflows()) console.log(f);
}
