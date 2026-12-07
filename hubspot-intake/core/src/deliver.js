// The delivery engine: one pure function that, given an outbox item, its saved state and the
// response to the last request, returns the next request, "done", or "failed".
//
//   n8n loop:  claim → step → [HTTP request → save checkpoint → step]* → complete | mark failed
//
// Because the state is saved after every response, a crash or retry continues where it
// stopped: a contact or deal that was already created is never created twice.

import {
  searchContactRequest, pickContact, readContactRequest, createContactRequest, contactPatch,
  updateContactRequest, existingIdFromConflict, searchDealRequest, pickDeal, createDealRequest,
  inquiryNoteHtml, followUpNoteHtml, createNoteRequest, hubspotConfig, escapeHtml,
} from './hubspot.js';
import { SLACK_POST, leadSlackMessage, slackResult } from './slack.js';
import { draftRequest, parseDraft, isTransientStatus, AiOutputError } from './ai.js';
import { draftMessageId, buildRawMessage, replySubject, findDraftRequest, createDraftRequest } from './gmail.js';
import { senderOf } from './capture.js';

const MAX_STEPS = 15;

class StepFail extends Error {
  constructor(message, permanent = false) {
    super(message);
    this.permanent = permanent;
  }
}

const bodyText = (b) => (typeof b === 'string' ? b : JSON.stringify(b ?? '')).slice(0, 500);

// Generic HTTP outcome. `expect` are the statuses the caller handles itself.
function check(service, resp, expect = []) {
  if (!resp || (resp.statusCode == null && resp.error)) {
    throw new StepFail(`${service}: network error or timeout: ${bodyText(resp?.error?.message ?? resp?.error)}`);
  }
  const status = Number(resp.statusCode);
  if (status >= 200 && status < 300) return { status, body: resp.body ?? {} };
  if (expect.includes(status)) return { status, body: resp.body ?? {} };
  if (status === 401) throw new StepFail(`${service}: credentials rejected (401). Reconnect the ${service} credential in n8n.`, true);
  if (status === 403) throw new StepFail(`${service}: permission denied (403), a scope is missing: ${bodyText(resp.body)}`, true);
  if (isTransientStatus(status)) throw new StepFail(`${service}: HTTP ${status} (will retry): ${bodyText(resp.body)}`);
  throw new StepFail(`${service}: HTTP ${status}: ${bodyText(resp.body)}`, true);
}

// ---------------------------------------------------------------------------
// hubspot_sync: contact (search → read → update | create), deal, note
// ---------------------------------------------------------------------------

function planSync(item, s) {
  const cfg = item.settings ?? {};
  const h = hubspotConfig(cfg);
  if (!s.contact_done) {
    if (!s.contact_id) {
      const known = item.contact.hubspot_contact_id;
      if (known && !s.known_gone) {
        s.contact_id = known;
        return { tag: 'read_contact', request: readContactRequest(known, cfg) };
      }
      if (!s.searched) return { tag: 'search_contact', request: searchContactRequest(item, cfg) };
      return { tag: 'create_contact', request: createContactRequest(item, cfg) };
    }
    if (!s.contact_read) return { tag: 'read_contact', request: readContactRequest(s.contact_id, cfg) };
    const patch = contactPatch(item, s.contact_props, cfg, { skipEmail: s.email_conflict });
    if (Object.keys(patch).length === 0) {
      s.contact_done = true;
    } else {
      return { tag: 'update_contact', request: updateContactRequest(s.contact_id, patch) };
    }
  }
  const wantDeal = item.inquiry.category === 'sales' && h.createDeals;
  if (wantDeal && !s.deal_done) {
    if (item.inquiry.hubspot_deal_id) {
      s.deal_id = item.inquiry.hubspot_deal_id;
      s.deal_done = true;
    } else if (!s.deal_searched) {
      return { tag: 'search_deal', request: searchDealRequest(item, s.contact_id, cfg) };
    } else {
      return { tag: 'create_deal', request: createDealRequest(item, s.contact_id, cfg) };
    }
  }
  if (!s.note_id) {
    return { tag: 'create_note', request: createNoteRequest(inquiryNoteHtml(item, s), s.contact_id, s.deal_id, item.inquiry.first_seen_at) };
  }
  return {
    result: {
      contact_id: s.contact_id, deal_id: s.deal_id ?? null, note_id: s.note_id,
      deal_reused: Boolean(s.deal_reused), hubspot_duplicates: s.hubspot_duplicates ?? [], email_conflict: Boolean(s.email_conflict),
    },
  };
}

function handleSync(item, s, tag, resp) {
  const cfg = item.settings ?? {};
  switch (tag) {
    case 'search_contact': {
      const { body } = check('HubSpot', resp);
      const results = body.results ?? [];
      s.searched = true;
      if (results.length) {
        const best = pickContact(results, item, cfg);
        s.contact_id = best.id;
        s.contact_props = best.properties ?? {};
        s.contact_read = true;
        if (results.length > 1) s.hubspot_duplicates = results.map((r) => r.id);
      }
      return;
    }
    case 'read_contact': {
      const { status, body } = check('HubSpot', resp, [404]);
      if (status === 404) {
        // Deleted in HubSpot (or merged away): find or create it again.
        s.contact_id = null;
        s.contact_read = false;
        s.known_gone = true;
        return;
      }
      s.contact_id = body.id ?? s.contact_id; // a merged contact answers with the surviving id
      s.contact_props = body.properties ?? {};
      s.contact_read = true;
      return;
    }
    case 'create_contact': {
      const { status, body } = check('HubSpot', resp, [409]);
      if (status === 409) {
        const existing = existingIdFromConflict(body);
        if (!existing) {
          // Our own id is already on a contact the search index has not caught up with yet.
          s.searched = false;
          throw new StepFail(`HubSpot: contact conflict without an id, will search again later: ${bodyText(body)}`);
        }
        s.contact_id = existing;
        s.contact_read = false;
        return;
      }
      s.contact_id = body.id;
      s.contact_props = body.properties ?? {};
      s.contact_read = true;
      s.contact_done = true;
      s.contact_created = true;
      return;
    }
    case 'update_contact': {
      const { status, body } = check('HubSpot', resp, [409]);
      if (status === 409) {
        // The email already belongs to another HubSpot contact: never steal it. Flag it in the note.
        if (s.email_conflict) throw new StepFail(`HubSpot: update conflict: ${bodyText(body)}`, true);
        s.email_conflict = true;
        return;
      }
      s.contact_props = { ...(s.contact_props ?? {}), ...(body.properties ?? {}) };
      s.contact_done = true;
      return;
    }
    case 'search_deal': {
      const { body } = check('HubSpot', resp);
      s.deal_searched = true;
      const found = pickDeal(body.results ?? [], item, cfg);
      if (found) {
        s.deal_id = found.id;
        s.deal_reused = found.reused;
        s.deal_done = true;
      }
      return;
    }
    case 'create_deal': {
      const { status, body } = check('HubSpot', resp, [409]);
      if (status === 409) {
        s.deal_conflicts = (s.deal_conflicts ?? 0) + 1;
        s.deal_searched = false; // our deal exists already: the search will find it
        if (s.deal_conflicts > 1) throw new StepFail('HubSpot: deal exists but is not searchable yet, will retry');
        return;
      }
      s.deal_id = body.id;
      s.deal_done = true;
      return;
    }
    case 'create_note': {
      const { body } = check('HubSpot', resp);
      s.note_id = body.id;
      return;
    }
    default:
      throw new StepFail(`unknown step ${tag}`, true);
  }
}

// ---------------------------------------------------------------------------
// hubspot_note: a later message from the same person, on the same contact/deal
// ---------------------------------------------------------------------------

function planNote(item, s) {
  const contactId = item.contact.hubspot_contact_id;
  if (!contactId) throw new StepFail('the contact is not in HubSpot yet', false);
  if (!s.note_id) {
    return { tag: 'note', request: createNoteRequest(followUpNoteHtml(item), contactId, item.inquiry.hubspot_deal_id, item.payload?.occurred_at) };
  }
  return { result: { note_id: s.note_id } };
}

function handleNote(item, s, tag, resp) {
  const { body } = check('HubSpot', resp);
  s.note_id = body.id;
}

// ---------------------------------------------------------------------------
// slack_notify
// ---------------------------------------------------------------------------

function planSlack(item, s) {
  if (!s.slack_ts) {
    return { tag: 'post', request: { service: 'slack', method: 'POST', url: SLACK_POST, body: leadSlackMessage(item, s) } };
  }
  return { result: { slack_ts: s.slack_ts } };
}

function handleSlack(item, s, tag, resp) {
  const r = slackResult(resp);
  if (!r.ok) throw new StepFail(r.error, !r.transient);
  s.slack_ts = r.ts ?? 'sent';
}

// ---------------------------------------------------------------------------
// reply_draft: AI writes it, then a Gmail draft (email/website) or a HubSpot note (WhatsApp)
// ---------------------------------------------------------------------------

export function draftTarget(item) {
  const ev = item.source_event ?? {};
  const p = ev.payload ?? {};
  if (ev.channel === 'email' && p.headers) {
    const to = senderOf(p);
    if (to) {
      return { kind: 'gmail', to, threadId: p.thread_id ?? null, inReplyTo: p.headers.message_id ?? null,
        references: p.extra_headers?.references ?? null, subject: replySubject(p.headers.subject) };
    }
  }
  const email = item.contact.emails?.[0];
  if (email) return { kind: 'gmail', to: email, threadId: null, inReplyTo: null, references: null, subject: null };
  return { kind: 'hubspot_note' };
}

function planDraft(item, s) {
  const cfg = item.settings ?? {};
  if (!s.draft) {
    return { tag: 'ai_draft', request: { service: 'openai', method: 'POST', url: 'https://api.openai.com/v1/chat/completions',
      body: draftRequest({ ...item, language: item.inquiry.context?.language }, cfg) } };
  }
  const target = draftTarget(item);
  if (target.kind === 'gmail') {
    const messageId = draftMessageId(item.inquiry.id, cfg.drafts?.message_id_domain);
    if (!s.draft_checked) return { tag: 'find_draft', request: findDraftRequest(messageId) };
    if (!s.draft_id) {
      const raw = buildRawMessage({ to: target.to, subject: target.subject ?? s.draft.subject, body: s.draft.body,
        messageId, inReplyTo: target.inReplyTo, references: target.references });
      return { tag: 'create_draft', request: createDraftRequest(raw, target.threadId) };
    }
    return { result: { draft_id: s.draft_id, target: 'gmail' } };
  }
  const contactId = item.contact.hubspot_contact_id;
  if (!contactId) throw new StepFail('the contact is not in HubSpot yet');
  if (!s.note_id) {
    const html = `<p><strong>Suggested reply (review before sending on ${escapeHtml(item.inquiry.channel)}):</strong></p><p>${escapeHtml(s.draft.body).replace(/\r?\n/g, '<br>')}</p><p><em>Written by AI, not sent.</em></p>`;
    return { tag: 'draft_note', request: createNoteRequest(html, contactId, item.inquiry.hubspot_deal_id, null) };
  }
  return { result: { note_id: s.note_id, target: 'hubspot_note' } };
}

function handleDraft(item, s, tag, resp) {
  switch (tag) {
    case 'ai_draft': {
      const r = check('OpenAI', resp);
      try {
        s.draft = parseDraft(r);
      } catch (err) {
        if (err instanceof AiOutputError) throw new StepFail(`OpenAI draft unusable: ${err.message}`);
        throw err;
      }
      return;
    }
    case 'find_draft': {
      const { body } = check('Gmail', resp);
      s.draft_checked = true;
      if (body.messages?.length) s.draft_id = `existing:${body.messages[0].id}`;
      return;
    }
    case 'create_draft': {
      const { body } = check('Gmail', resp);
      s.draft_id = body.id;
      return;
    }
    case 'draft_note': {
      const { body } = check('HubSpot', resp);
      s.note_id = body.id;
      return;
    }
    default:
      throw new StepFail(`unknown step ${tag}`, true);
  }
}

// ---------------------------------------------------------------------------

const KINDS = {
  hubspot_sync: [planSync, handleSync],
  hubspot_note: [planNote, handleNote],
  slack_notify: [planSlack, handleSlack],
  reply_draft: [planDraft, handleDraft],
};

/**
 * @param {{item: object, state?: object, response?: {statusCode?: number, body?: any, error?: any}|null}} input
 * @returns {{type: 'request', state: object, request: object} | {type: 'done', state: object, result: object}
 *          | {type: 'fail', state: object, error: string, permanent: boolean}}
 */
export function step({ item, state: saved, response = null }) {
  const state = JSON.parse(JSON.stringify(saved ?? {}));
  const kind = KINDS[item?.kind];
  if (!kind) return { type: 'fail', state, error: `unknown outbox kind ${item?.kind}`, permanent: true };
  const [plan, handle] = kind;
  const tag = state.pending;
  delete state.pending;
  try {
    if (response == null) {
      // A new run (first attempt, or a retry after a failure/crash). If a request was in
      // flight its outcome is unknown: plan again from the last checkpoint.
      state.steps = 0;
    } else if (tag) {
      handle(item, state, tag, response);
    }
    state.steps = (state.steps ?? 0) + 1;
    if (state.steps > MAX_STEPS) throw new StepFail(`more than ${MAX_STEPS} steps in one run`);
    const next = plan(item, state);
    if (next.request) {
      state.pending = next.tag;
      return { type: 'request', state, request: next.request };
    }
    return { type: 'done', state, result: next.result };
  } catch (err) {
    if (err instanceof StepFail) return { type: 'fail', state, error: err.message, permanent: err.permanent };
    return { type: 'fail', state, error: `bug: ${err?.stack ?? err}`, permanent: true };
  }
}
