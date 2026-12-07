// Slack messages: the sales alert and the operations alerts. No I/O.

import { recordUrl } from './hubspot.js';

export const SLACK_POST = 'https://slack.com/api/chat.postMessage';

// Slack mrkdwn: escape the three control characters, never let customer text ping @channel.
export const slackEscape = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const CHANNEL = { email: 'Email', website: 'Website form', whatsapp: 'WhatsApp' };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function leadSlackMessage(item, state = {}) {
  const cfg = item.settings ?? {};
  const i = item.inquiry;
  const c = item.contact;
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.emails?.[0] || c.phones?.[0] || 'Unknown';
  const who = c.company ? `${name} (${c.company})` : name;
  const contactUrl = recordUrl(cfg, '0-1', c.hubspot_contact_id ?? state.contact_id);
  const dealUrl = recordUrl(cfg, '0-3', i.hubspot_deal_id ?? state.deal_id);
  const fields = [
    `*Channel:*\n${CHANNEL[i.channel] ?? i.channel}`,
    `*Priority:*\n${i.priority}`,
    `*Email:*\n${slackEscape(c.emails?.[0] ?? '—')}`,
    `*Phone:*\n${slackEscape(c.phones?.[0] ?? '—')}`,
  ];
  const notes = [];
  if (i.is_returning || Number(c.previous_inquiries) > 0) notes.push('Returning contact');
  if ((item.flags ?? []).includes('possible_merge')) notes.push('⚠️ Possible duplicate contact');
  const links = [contactUrl && `<${contactUrl}|Contact in HubSpot>`, dealUrl && `<${dealUrl}|Deal>`].filter(Boolean);
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: clip(`🔥 New sales inquiry: ${who}`, 150), emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: `*${slackEscape(i.summary)}*${i.interest ? `\nLooking for: ${slackEscape(i.interest)}` : ''}` } },
    { type: 'section', fields: fields.map((t) => ({ type: 'mrkdwn', text: t })) },
    { type: 'section', text: { type: 'mrkdwn', text: `>${slackEscape(clip(i.message ?? '', 600)).replace(/\n/g, '\n>')}` } },
  ];
  const ctx = [...notes, ...links];
  if (ctx.length) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: ctx.join(' · ') }] });
  return {
    channel: cfg.slack?.lead_channel ?? '#sales-leads',
    text: `New sales inquiry: ${who}: ${i.summary}`,
    blocks,
    unfurl_links: false,
    unfurl_media: false,
  };
}

// Slack answers HTTP 200 with {ok: false, error} for most problems.
export function slackResult(response) {
  const status = response?.statusCode;
  const body = response?.body ?? {};
  if (response?.error || status == null) return { ok: false, transient: true, error: `network: ${JSON.stringify(response?.error ?? 'no response').slice(0, 300)}` };
  if (status === 429 || status >= 500) return { ok: false, transient: true, error: `slack HTTP ${status}` };
  if (body.ok === true) return { ok: true, ts: body.ts };
  const err = String(body.error ?? `HTTP ${status}`);
  return { ok: false, transient: ['ratelimited', 'internal_error', 'service_unavailable', 'request_timeout', 'fatal_error'].includes(err), error: `slack: ${err}` };
}

// ---------------------------------------------------------------------------
// Operations alerts (to the alert channel, never to the sales channel)
// ---------------------------------------------------------------------------

/** health_report() → list of {key, text}. The key decides de-duplication (once a day). */
export function buildOpsAlerts(health) {
  const out = [];
  if (!health) return out;
  if (Number(health.dead_raw_events) > 0) {
    out.push({ key: `dead_raw:${health.dead_raw_events}`, text: `${health.dead_raw_events} message(s) could not be processed after 5 attempts. Check intake.raw_events where status = 'dead' (last_error says why), fix, then run select intake.reprocess_raw_event(<id>).` });
  }
  for (const d of health.dead_deliveries ?? []) {
    out.push({ key: `dead_outbox:${d.id}`, text: `Delivery #${d.id} (${d.kind}) failed for good: ${d.error}. After fixing the cause run select intake.retry_outbox(${d.id}); it continues where it stopped, without duplicates.` });
  }
  if (Number(health.stuck_raw_events) > 0) out.push({ key: 'stuck_raw', text: `${health.stuck_raw_events} message(s) are stuck in processing. Is the "Process" workflow active?` });
  if (Number(health.stuck_deliveries) > 0) out.push({ key: 'stuck_outbox', text: `${health.stuck_deliveries} delivery(ies) waiting more than 30 minutes. Is the "Deliver" workflow active? Is HubSpot/Slack/Gmail reachable?` });
  for (const r of health.waiting_for_human ?? []) {
    out.push({ key: `review:${r.id}`, text: `A message waits for a human (${r.kind}, ${r.age_minutes} min): ${r.note ?? ''}. See the intake.open_reviews view.` });
  }
  for (const s of health.silent_channels ?? []) {
    out.push({ key: `silent:${s.channel}`, text: `No ${s.channel} message received for more than ${s.max_silence} (last: ${s.last_received_at ?? 'never'}). Is the channel still connected?` });
  }
  return out;
}

export function opsAlertMessage(cfg, text) {
  return { channel: cfg?.slack?.alert_channel ?? '#automation-alerts', text: `⚠️ Lead Intake: ${text}`, unfurl_links: false };
}
