// Turning what arrives (a Gmail message, a website form POST) into capture_raw_event arguments.
// No I/O. Runs in tests and inside n8n Code nodes.

import { payloadFromGmailMessage, externalIdOf, occurredAtOf } from '../../../lead-core/src/email/gmail.js';
import { extractAddresses } from '../../../lead-core/src/email/text.js';
import { sha256Hex } from '../../../lead-core/src/sha256.js';

const EXTRA_HEADERS = ['Auto-Submitted', 'Precedence', 'List-Unsubscribe', 'List-Id', 'X-Autoreply', 'X-Auto-Response-Suppress', 'References', 'In-Reply-To'];

function header(msg, name) {
  return (msg.payload?.headers ?? []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
}

// The address to answer: Reply-To if present (forms send "from" a robot and "reply-to" the person), else From.
export function senderOf(payload) {
  const h = payload.headers ?? {};
  return extractAddresses(h.reply_to)[0] ?? extractAddresses(h.from)[0] ?? null;
}

export function captureFromGmail(msg) {
  const payload = payloadFromGmailMessage(msg);
  payload.extra_headers = {};
  for (const name of EXTRA_HEADERS) {
    const v = header(msg, name);
    if (v != null) payload.extra_headers[name.toLowerCase()] = v;
  }
  return {
    channel: 'email',
    external_id: externalIdOf(payload),
    sender: senderOf(payload),
    occurred_at: occurredAtOf(payload),
    payload,
    content_hash: null,
  };
}

// ---------------------------------------------------------------------------
// Website form
// ---------------------------------------------------------------------------

const MAX_FIELDS = 40;
const MAX_VALUE = 5000;
const META_KEYS = new Set(['submission_id', 'submissionid', 'form_id', 'formid', 'form_name', 'page_url', 'pageurl', 'source_url']);

// Only plain values, bounded: the form endpoint is public, the payload must not be a way to
// fill the database.
export function sanitizeFields(body) {
  const out = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(body)) {
    if (n >= MAX_FIELDS) break;
    const key = String(k).slice(0, 100);
    if (v == null) continue;
    let value;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') value = String(v);
    else if (Array.isArray(v)) value = v.filter((x) => typeof x === 'string' || typeof x === 'number').join(', ');
    else continue;
    value = value.slice(0, MAX_VALUE).trim();
    if (!value) continue;
    out[key] = value;
    n += 1;
  }
  return out;
}

const stableJson = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));

const findField = (fields, re) => {
  const key = Object.keys(fields).find((k) => re.test(k));
  return key ? fields[key] : null;
};

/**
 * @param {object} body       the POSTed JSON (or form fields)
 * @param {string} receivedAt ISO time the webhook received it
 */
export function captureFromWebsite(body, receivedAt = new Date().toISOString()) {
  const all = sanitizeFields(body);
  const fields = {};
  const meta = {};
  for (const [k, v] of Object.entries(all)) (META_KEYS.has(k.toLowerCase()) ? meta : fields)[k] = v;
  if (Object.keys(fields).length === 0) {
    const err = new Error('empty form submission');
    err.code = 'EMPTY_FORM';
    throw err;
  }
  const contentHash = sha256Hex(stableJson(fields));
  const submissionId = meta.submission_id ?? meta.submissionId ?? meta.submissionid ?? null;
  const emailField = findField(fields, /e-?mail/i);
  return {
    channel: 'website',
    // Without a submission id from the form, the content hash + a 10-minute bucket is the key;
    // the database also rejects the same content again inside 10 minutes (double click).
    external_id: submissionId ? `web:${submissionId}` : `web:${contentHash}:${Math.floor(Date.parse(receivedAt) / 600000)}`,
    sender: emailField ? String(emailField).trim().toLowerCase().slice(0, 320) : null,
    occurred_at: receivedAt,
    payload: { fields, meta },
    content_hash: contentHash,
  };
}
