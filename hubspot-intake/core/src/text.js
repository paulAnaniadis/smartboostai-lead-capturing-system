// What a unit (one email, one form, or a WhatsApp burst) says, as plain text for the AI and
// for HubSpot notes, plus the deterministic "this is automated mail" pre-filter.

import { htmlToText } from '../../../lead-core/src/email/text.js';

const MAX_TEXT = 8000;

// Drop the quoted history of a reply ("On Mon, X wrote:" and "> " lines). The signature stays:
// that is often where the phone number is.
export function stripQuoted(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\s*On .{3,200}wrote:\s*$/i.test(line)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line)) break;
    if (/^\s*From:\s.+/i.test(line) && out.length > 3 && /^\s*$/.test(out[out.length - 1] ?? '')) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function emailBody(payload) {
  const text = payload.text && payload.text.trim() ? payload.text : htmlToText(payload.html ?? '');
  return stripQuoted(text);
}

function whatsappLine(p) {
  const m = p.message ?? {};
  switch (m.type) {
    case 'text': return m.text?.body ?? '';
    case 'image': case 'video': case 'document':
      return `[${m.type}${m[m.type]?.filename ? ` ${m[m.type].filename}` : ''}]${m[m.type]?.caption ? ` ${m[m.type].caption}` : ''}`;
    case 'audio': return '[voice message]';
    case 'location': return `[location ${m.location?.name ?? ''} ${m.location?.address ?? ''}]`.trim();
    case 'contacts': return '[shared contact]';
    case 'button': return m.button?.text ?? '[button]';
    case 'interactive': return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '[interactive]';
    default: return `[${m.type ?? 'message'}]`;
  }
}

const clip = (s) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n[…truncated]` : s);

/**
 * @param {{channel: string, sender?: string, payloads: object[]}} unit
 * @returns {{subject: string|null, text: string, display_name: string|null}}
 */
export function unitText(unit) {
  const ps = unit.payloads ?? [];
  if (unit.channel === 'email') {
    const p = ps[0] ?? {};
    const subject = p.headers?.subject ?? null;
    const from = p.headers?.from ?? '';
    const display = (from.match(/^\s*"?([^"<]+?)"?\s*</) ?? [])[1]?.trim() || null;
    return { subject, text: clip(emailBody(p)), display_name: display };
  }
  if (unit.channel === 'website') {
    const fields = ps[0]?.fields ?? {};
    const text = Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n');
    return { subject: ps[0]?.meta?.form_name ?? 'Website form', text: clip(text), display_name: null };
  }
  if (unit.channel === 'whatsapp') {
    const lines = ps.map(whatsappLine).filter((l) => l && l.trim());
    const display = ps.map((p) => p.contact?.profile?.name).find(Boolean) ?? null;
    return { subject: null, text: clip(lines.join('\n')), display_name: display };
  }
  throw new Error(`unitText: unknown channel ${unit.channel}`);
}

// ---------------------------------------------------------------------------
// Automated mail: no AI call, no lead. Deterministic, cheap, explainable.
// ---------------------------------------------------------------------------

/**
 * @returns {string|null} the reason it is automated, or null
 */
export function automatedReason(unit, cfg = {}) {
  if (unit.channel !== 'email') return null;
  const p = unit.payloads?.[0] ?? {};
  const h = p.extra_headers ?? {};
  const sender = String(unit.sender ?? '').toLowerCase();
  if (!sender) return 'no sender address';
  const [local, domain] = sender.split('@');
  if (h['auto-submitted'] && !/^no$/i.test(h['auto-submitted'].trim())) return `auto-submitted: ${h['auto-submitted']}`;
  if (h['precedence'] && /bulk|junk|list/i.test(h['precedence'])) return `precedence: ${h['precedence']}`;
  if (h['list-id']) return 'mailing list';
  if (h['x-autoreply']) return 'auto-reply';
  const ignore = (cfg.ignore_senders ?? []).map((s) => String(s).toLowerCase());
  if (ignore.some((s) => local === s || local.startsWith(`${s}+`) || local.startsWith(`${s}-`))) return `sender ${local}@`;
  const own = (cfg.own_domains ?? []).map((d) => String(d).toLowerCase().replace(/^@/, ''));
  if (own.includes(domain)) return 'sent by our own team';
  return null;
}
