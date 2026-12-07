// From (unit, AI classification) to what happens next: ingest / review / ignore.
//
// Identity rule: phones and emails come from deterministic places first (the email sender, the
// WhatsApp number, the form's fields). Values the AI extracted from the text are accepted ONLY
// if they literally appear in the text, so a hallucinated email can never merge two people.

import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { normalizePhones, normalizeEmails, normalizeName } from '../../../lead-core/src/normalize.js';
import { unitText } from './text.js';

const findField = (fields, re) => {
  const key = Object.keys(fields ?? {}).find((k) => re.test(k));
  return key ? fields[key] : null;
};
const fieldsMatching = (fields, re) => Object.entries(fields ?? {}).filter(([k]) => re.test(k)).map(([, v]) => v);

const RE_EMAIL = /e-?mail/i;
const RE_PHONE = /phone|mobile|tel|whats.?app|cell/i;
const RE_FIRST = /first.?name|given.?name|^fname$/i;
const RE_LAST = /last.?name|surname|family.?name|^lname$/i;
const RE_NAME = /^(your[ _-]?)?name$|full.?name|contact.?name/i;
const RE_COMPANY = /company|business|organi[sz]ation|employer/i;

export function emailAppearsIn(email, text) {
  return Boolean(email) && String(text ?? '').toLowerCase().includes(String(email).toLowerCase());
}

// The national number (without trunk 0 or country code) must appear in the digits of the text.
export function phoneAppearsIn(e164, text) {
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return false;
  return String(text ?? '').replace(/\D/g, '').includes(String(parsed.nationalNumber));
}

function addPhones(out, values, origin, region) {
  for (const v of values) {
    const { phones, unparsed } = normalizePhones([v], region);
    for (const p of phones) if (!out.phones.some((x) => x.e164 === p.e164)) out.phones.push({ ...p, origin });
    out.unparsed.push(...unparsed);
  }
}

function addEmails(out, values, origin, ownDomains) {
  const { emails } = normalizeEmails(values);
  for (const e of emails) {
    const domain = e.value.split('@')[1];
    if (ownDomains.includes(domain)) continue; // the business's own address is not the customer's
    if (!out.emails.some((x) => x.value === e.value)) out.emails.push({ ...e, origin });
  }
}

/**
 * @param {{channel: string, sender: string|null, payloads: object[]}} unit
 * @param {ReturnType<import('./ai.js').parseClassification>} ai
 * @param {object} cfg settings.config
 * @returns {{action: 'ingest', lead: object} | {action: 'review', kind: string, note: string} | {action: 'ignore', reason: string}}
 */
export function decide(unit, ai, cfg = {}) {
  if (ai.category === 'irrelevant') {
    return { action: 'ignore', reason: `not a lead: ${ai.reason ?? ai.summary}` };
  }
  const minConfidence = Number(cfg.min_confidence ?? 0.6);
  if (ai.confidence < minConfidence) {
    return { action: 'review', kind: 'low_confidence',
      note: `AI is not sure (${ai.confidence.toFixed(2)}) this is ${ai.category}: ${ai.reason ?? ai.summary}` };
  }

  const region = cfg.default_region ?? 'AU';
  const ownDomains = (cfg.own_domains ?? []).map((d) => String(d).toLowerCase().replace(/^@/, ''));
  const content = unitText(unit);
  const fullText = [content.subject, content.text].filter(Boolean).join('\n');
  const ids = { phones: [], emails: [], unparsed: [] };
  const fields = unit.channel === 'website' ? unit.payloads?.[0]?.fields ?? {} : {};

  // 1. Deterministic identifiers.
  if (unit.channel === 'email' && unit.sender) addEmails(ids, [unit.sender], 'email_from', ownDomains);
  if (unit.channel === 'whatsapp' && unit.sender) addPhones(ids, [`+${String(unit.sender).replace(/\D/g, '')}`], 'whatsapp', region);
  if (unit.channel === 'website') {
    addEmails(ids, fieldsMatching(fields, RE_EMAIL), 'form', ownDomains);
    addPhones(ids, fieldsMatching(fields, RE_PHONE), 'form', region);
  }

  // 2. AI-extracted, only if really written in the message.
  if (ai.contact.email && emailAppearsIn(ai.contact.email, fullText)) addEmails(ids, [ai.contact.email], 'message_text', ownDomains);
  if (ai.contact.phone) {
    const { phones } = normalizePhones([ai.contact.phone], region);
    const verified = phones.filter((p) => phoneAppearsIn(p.e164, fullText)).map((p) => p.raw);
    addPhones(ids, verified, 'message_text', region);
  }

  // 3. Name and company: form fields > AI (only if written) > display name.
  const written = (v) => (v && fullText.toLowerCase().includes(String(v).toLowerCase()) ? v : null);
  let nameInput;
  if (findField(fields, RE_FIRST) || findField(fields, RE_LAST)) {
    nameInput = { first_name: findField(fields, RE_FIRST), last_name: findField(fields, RE_LAST) };
  } else if (findField(fields, RE_NAME)) {
    nameInput = { name: findField(fields, RE_NAME) };
  } else if (written(ai.contact.first_name) || written(ai.contact.last_name)) {
    nameInput = { first_name: written(ai.contact.first_name), last_name: written(ai.contact.last_name) };
  } else if (ai.contact.first_name && content.display_name?.toLowerCase().includes(ai.contact.first_name.toLowerCase())) {
    nameInput = { first_name: ai.contact.first_name, last_name: ai.contact.last_name };
  } else {
    nameInput = { name: content.display_name };
  }
  const name = normalizeName(nameInput);
  const company = findField(fields, RE_COMPANY) ?? written(ai.contact.company);

  return {
    action: 'ingest',
    lead: {
      channel: unit.channel,
      category: ai.category,
      priority: ai.priority,
      confidence: ai.confidence,
      first_name: name.first_name,
      last_name: name.last_name,
      full_name: name.full_name_raw,
      name_tokens: name.name_tokens,
      company: company ? String(company).trim().slice(0, 200) : null,
      phones: ids.phones,
      emails: ids.emails,
      subject: content.subject,
      summary: ai.summary,
      interest: ai.interest,
      message: content.text,
      context: {
        language: ai.language,
        ai_reason: ai.reason,
        display_name: content.display_name,
        ...(ids.unparsed.length ? { unparsed_phones: ids.unparsed } : {}),
        ...(unit.channel === 'email' ? {
          gmail_thread_id: unit.payloads?.[0]?.thread_id ?? null,
          message_id: unit.payloads?.[0]?.headers?.message_id ?? null,
        } : {}),
      },
    },
  };
}
