// Shared fixtures for the intake-core tests.

export const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const CFG = {
  business_name: 'Acme Services',
  business_description: 'IT support for dental clinics.',
  default_region: 'AU',
  min_confidence: 0.6,
  own_domains: ['acme.example'],
  ignore_senders: ['noreply', 'no-reply', 'mailer-daemon'],
  hubspot: { portal_id: '123456', contact_id_property: 'intake_contact_id', deal_inquiry_property: 'intake_inquiry_id',
    create_deals: true, deal_pipeline: 'default', deal_stage: 'appointmentscheduled', new_contact_lifecycle_stage: 'lead' },
  slack: { lead_channel: '#sales-leads', alert_channel: '#automation-alerts', notify_priorities: ['high'] },
  drafts: { enabled: true, tone: 'friendly', signature: 'Kind regards,\nAcme' },
};

export function gmailMessage({ from = 'Sarah Mitchell <sarah@brightdental.example>', subject = 'Quote for 3 clinics', text, headers = [], id = 'g1' } = {}) {
  return {
    id, threadId: `t-${id}`, internalDate: String(Date.parse('2026-12-07T09:00:00Z')),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: from },
        { name: 'To', value: 'hello@acme.example' },
        { name: 'Subject', value: subject },
        { name: 'Message-ID', value: `<${id}@mail.example>` },
        ...headers,
      ],
      parts: [{ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }],
        body: { data: b64url(text ?? 'Hi,\nWe run 3 dental clinics in Sydney and need IT support. Can we get a quote?\n\nSarah Mitchell\nBright Dental\nMobile: 0491 570 156') } }],
    },
  };
}

export const aiResponse = (obj, extra = {}) => ({
  statusCode: 200,
  body: { choices: [{ message: { content: JSON.stringify(obj) }, finish_reason: 'stop', ...extra }] },
});

export function classification(over = {}) {
  return {
    category: 'sales', priority: 'high', confidence: 0.92, language: 'en',
    contact: { first_name: 'Sarah', last_name: 'Mitchell', company: 'Bright Dental', email: null, phone: '0491 570 156' },
    interest: 'IT support for 3 clinics', summary: 'Wants a quote for IT support for 3 dental clinics.', reason: 'Asks for a quote.',
    ...over,
    contact: { first_name: 'Sarah', last_name: 'Mitchell', company: 'Bright Dental', email: null, phone: '0491 570 156', ...(over.contact ?? {}) },
  };
}

export function waPayload(text, { id = 'wamid.1', waId = '61491570156', name = 'Sarah', ts = 1796634000 } = {}) {
  return {
    via: 'webhook', direction: 'in',
    message: { id, from: waId, timestamp: String(ts), type: 'text', text: { body: text } },
    metadata: { phone_number_id: '999' },
    contact: { wa_id: waId, profile: { name } },
  };
}
