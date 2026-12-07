// Gmail drafts: an RFC 2822 message, base64url encoded, without Node built-ins
// (the n8n Code node sandbox has no Buffer guarantee).

import { utf8Encode } from '../../../lead-core/src/bytes.js';
import { sha256Hex } from '../../../lead-core/src/sha256.js';

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
      + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=')
      + (i + 2 < bytes.length ? B64[n & 63] : '=');
  }
  return out;
}

export const base64Url = (s) => bytesToBase64(utf8Encode(s)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Non-ASCII header values as RFC 2047 encoded words.
export function encodeHeader(value) {
  const v = String(value ?? '').replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${bytesToBase64(utf8Encode(v))}?=`;
}

const cleanAddress = (a) => String(a ?? '').replace(/[\r\n<>",;]/g, '').trim();

// Deterministic Message-ID: lets a retry find a draft it already created.
export function draftMessageId(inquiryId, domain = 'lead-intake.local') {
  return `<intake-draft-${inquiryId}-${sha256Hex(`draft:${inquiryId}`).slice(0, 12)}@${domain}>`;
}

/**
 * @param {{to: string, subject: string, body: string, messageId: string, inReplyTo?: string, references?: string, fromName?: string}} m
 */
export function buildRawMessage(m) {
  const to = cleanAddress(m.to);
  if (!to.includes('@')) throw new Error(`invalid recipient ${m.to}`);
  const lines = [`To: ${to}`, `Subject: ${encodeHeader(m.subject)}`, `Message-ID: ${m.messageId}`];
  if (m.inReplyTo) lines.push(`In-Reply-To: ${m.inReplyTo}`, `References: ${[m.references, m.inReplyTo].filter(Boolean).join(' ')}`);
  lines.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '');
  const body = bytesToBase64(utf8Encode(String(m.body).replace(/\r?\n/g, '\r\n'))).replace(/(.{76})/g, '$1\r\n');
  return base64Url(`${lines.join('\r\n')}\r\n${body}`);
}

export const replySubject = (s) => (/^\s*re:/i.test(s ?? '') ? s : `Re: ${s ?? 'your inquiry'}`);

export function findDraftRequest(messageId) {
  return {
    service: 'gmail', method: 'GET', url: `${GMAIL_API}/messages`,
    qs: { q: `in:drafts rfc822msgid:${messageId.replace(/[<>]/g, '')}`, maxResults: '1' },
  };
}

export function createDraftRequest(raw, threadId) {
  return {
    service: 'gmail', method: 'POST', url: `${GMAIL_API}/drafts`,
    body: { message: threadId ? { raw, threadId } : { raw } },
  };
}
