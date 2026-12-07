// HubSpot request builders and record formatting. No I/O: deliver.js decides the order,
// n8n sends the requests with the HubSpot credential.

export const HUBSPOT_API = 'https://api.hubapi.com';

// HubSpot-defined association types (v4 ids, accepted by the v3 create endpoints).
export const ASSOC = { DEAL_TO_CONTACT: 3, NOTE_TO_CONTACT: 202, NOTE_TO_DEAL: 214 };

export const CONTACT_PROPERTIES = ['email', 'phone', 'mobilephone', 'firstname', 'lastname', 'company', 'lifecyclestage'];

const assoc = (id, typeId) => ({ to: { id: String(id) }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: typeId }] });

export function hubspotConfig(cfg = {}) {
  const h = cfg.hubspot ?? {};
  return {
    portalId: h.portal_id ? String(h.portal_id) : null,
    appHost: h.app_host ?? 'app.hubspot.com',
    contactProp: h.contact_id_property ?? 'intake_contact_id',
    dealProp: h.deal_inquiry_property ?? 'intake_inquiry_id',
    createDeals: h.create_deals !== false,
    pipeline: h.deal_pipeline ?? 'default',
    stage: h.deal_stage ?? 'appointmentscheduled',
    lifecycle: h.new_contact_lifecycle_stage ?? 'lead',
  };
}

export function recordUrl(cfg, objectTypeId, id) {
  const h = hubspotConfig(cfg);
  if (!h.portalId || !id) return null;
  return `https://${h.appHost}/contacts/${h.portalId}/record/${objectTypeId}/${id}`;
}

// ---------------------------------------------------------------------------
// Contact
// ---------------------------------------------------------------------------

// One search, OR of: our own id (finds what we created before a crash), each email, the phone.
// HubSpot allows at most 5 filter groups.
export function searchContactRequest(item, cfg) {
  const h = hubspotConfig(cfg);
  const c = item.contact;
  const groups = [{ filters: [{ propertyName: h.contactProp, operator: 'EQ', value: c.id }] }];
  for (const e of (c.emails ?? []).slice(0, 2)) groups.push({ filters: [{ propertyName: 'email', operator: 'EQ', value: e }] });
  const phone = c.phones?.[0];
  if (phone) {
    groups.push({ filters: [{ propertyName: 'phone', operator: 'EQ', value: phone }] });
    if (groups.length < 5) groups.push({ filters: [{ propertyName: 'mobilephone', operator: 'EQ', value: phone }] });
  }
  return {
    service: 'hubspot', method: 'POST', url: `${HUBSPOT_API}/crm/v3/objects/contacts/search`,
    body: { filterGroups: groups.slice(0, 5), properties: [...CONTACT_PROPERTIES, h.contactProp], limit: 10 },
  };
}

// Several HubSpot contacts match: prefer the one we created, then email, then phone.
export function pickContact(results, item, cfg) {
  const h = hubspotConfig(cfg);
  const c = item.contact;
  const emails = new Set((c.emails ?? []).map((e) => e.toLowerCase()));
  const phones = new Set(c.phones ?? []);
  const score = (r) => {
    const p = r.properties ?? {};
    if (p[h.contactProp] === c.id) return 3;
    if (p.email && emails.has(String(p.email).toLowerCase())) return 2;
    if (phones.has(p.phone) || phones.has(p.mobilephone)) return 1;
    return 0;
  };
  return [...results].sort((a, b) => score(b) - score(a) || Number(a.id) - Number(b.id))[0] ?? null;
}

export function readContactRequest(id, cfg) {
  const h = hubspotConfig(cfg);
  return {
    service: 'hubspot', method: 'GET', url: `${HUBSPOT_API}/crm/v3/objects/contacts/${encodeURIComponent(id)}`,
    qs: { properties: [...CONTACT_PROPERTIES, h.contactProp].join(',') },
  };
}

export function createContactRequest(item, cfg) {
  const h = hubspotConfig(cfg);
  const c = item.contact;
  const props = {
    [h.contactProp]: c.id,
    email: c.emails?.[0] ?? undefined,
    phone: c.phones?.[0] ?? undefined,
    firstname: c.first_name ?? undefined,
    lastname: c.last_name ?? undefined,
    company: c.company ?? undefined,
    lifecyclestage: h.lifecycle || undefined,
  };
  return {
    service: 'hubspot', method: 'POST', url: `${HUBSPOT_API}/crm/v3/objects/contacts`,
    body: { properties: JSON.parse(JSON.stringify(props)) },
  };
}

// Fill only what is empty in HubSpot. The sales team's edits always win.
export function contactPatch(item, current, cfg, { skipEmail = false } = {}) {
  const h = hubspotConfig(cfg);
  const c = item.contact;
  const p = current ?? {};
  const empty = (k) => p[k] == null || String(p[k]).trim() === '';
  const patch = {};
  if (empty(h.contactProp)) patch[h.contactProp] = c.id;
  if (empty('firstname') && c.first_name) patch.firstname = c.first_name;
  if (empty('lastname') && c.last_name) patch.lastname = c.last_name;
  if (empty('company') && c.company) patch.company = c.company;
  if (!skipEmail && empty('email') && c.emails?.[0]) patch.email = c.emails[0];
  if (empty('phone') && empty('mobilephone') && c.phones?.[0]) patch.phone = c.phones[0];
  return patch;
}

export function updateContactRequest(id, patch) {
  return {
    service: 'hubspot', method: 'PATCH', url: `${HUBSPOT_API}/crm/v3/objects/contacts/${encodeURIComponent(id)}`,
    body: { properties: patch },
  };
}

// "Contact already exists. Existing ID: 12345"
export function existingIdFromConflict(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  const m = text.match(/Existing ID:\s*(\d+)/i);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Deal
// ---------------------------------------------------------------------------

// Our own deal for this inquiry (after a crash), or an open deal of the contact in the same
// pipeline: one open deal per person, not one per message.
export function searchDealRequest(item, contactId, cfg) {
  const h = hubspotConfig(cfg);
  return {
    service: 'hubspot', method: 'POST', url: `${HUBSPOT_API}/crm/v3/objects/deals/search`,
    body: {
      filterGroups: [
        { filters: [{ propertyName: h.dealProp, operator: 'EQ', value: String(item.inquiry.id) }] },
        { filters: [
          { propertyName: 'associations.contact', operator: 'EQ', value: String(contactId) },
          { propertyName: 'pipeline', operator: 'EQ', value: h.pipeline },
          { propertyName: 'hs_is_closed', operator: 'EQ', value: 'false' },
        ] },
      ],
      properties: ['dealname', 'dealstage', 'pipeline', 'hs_is_closed', h.dealProp],
      sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }],
      limit: 10,
    },
  };
}

export function pickDeal(results, item, cfg) {
  const h = hubspotConfig(cfg);
  const ours = results.find((r) => String(r.properties?.[h.dealProp] ?? '') === String(item.inquiry.id));
  if (ours) return { id: ours.id, reused: false };
  const open = results.find((r) => String(r.properties?.hs_is_closed) !== 'true');
  return open ? { id: open.id, reused: true } : null;
}

export function dealName(item) {
  const c = item.contact;
  const who = c.company || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.emails?.[0] || c.phones?.[0] || 'New lead';
  const what = item.inquiry.interest ? ` – ${item.inquiry.interest}` : '';
  return `${who}${what}`.slice(0, 200);
}

export function createDealRequest(item, contactId, cfg) {
  const h = hubspotConfig(cfg);
  return {
    service: 'hubspot', method: 'POST', url: `${HUBSPOT_API}/crm/v3/objects/deals`,
    body: {
      properties: { dealname: dealName(item), pipeline: h.pipeline, dealstage: h.stage, [h.dealProp]: String(item.inquiry.id) },
      associations: [assoc(contactId, ASSOC.DEAL_TO_CONTACT)],
    },
  };
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

export const escapeHtml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const nl2br = (s) => escapeHtml(s).replace(/\r?\n/g, '<br>');

const CHANNEL = { email: 'email', website: 'the website form', whatsapp: 'WhatsApp' };

export function inquiryNoteHtml(item, state = {}) {
  const i = item.inquiry;
  const c = item.contact;
  const parts = [
    `<p><strong>New ${i.category === 'sales' ? 'sales inquiry' : 'service request'} via ${CHANNEL[i.channel] ?? i.channel}</strong> · priority: ${escapeHtml(i.priority)}${i.is_returning ? ' · returning contact' : ''}</p>`,
    `<p><strong>Summary:</strong> ${escapeHtml(i.summary)}</p>`,
  ];
  if (i.interest) parts.push(`<p><strong>Looking for:</strong> ${escapeHtml(i.interest)}</p>`);
  if (i.subject) parts.push(`<p><strong>Subject:</strong> ${escapeHtml(i.subject)}</p>`);
  parts.push(`<p><strong>Message:</strong><br>${nl2br(i.message)}</p>`);
  const extra = [...(c.emails ?? []).slice(1), ...(c.phones ?? []).slice(1)];
  if (extra.length) parts.push(`<p><strong>Other contact details:</strong> ${escapeHtml(extra.join(', '))}</p>`);
  const flags = [];
  if ((item.flags ?? []).includes('possible_merge') || (state.hubspot_duplicates ?? []).length > 1) {
    flags.push('These details match more than one contact. Please check for a duplicate.');
  }
  if ((item.flags ?? []).includes('name_mismatch')) flags.push('The name differs from the one we know for this phone/email.');
  if (state.email_conflict) flags.push(`The email ${c.emails?.[0] ?? ''} belongs to another HubSpot contact.`);
  if (flags.length) parts.push(`<p>⚠️ ${flags.map(escapeHtml).join('<br>⚠️ ')}</p>`);
  parts.push('<p><em>Added automatically by Lead Intake.</em></p>');
  return parts.join('');
}

export function followUpNoteHtml(item) {
  const p = item.payload ?? {};
  return [
    `<p><strong>Follow-up message via ${CHANNEL[p.channel] ?? p.channel ?? 'unknown channel'}</strong></p>`,
    p.summary ? `<p><strong>Summary:</strong> ${escapeHtml(p.summary)}</p>` : '',
    `<p><strong>Message:</strong><br>${nl2br(p.message)}</p>`,
    '<p><em>Added automatically by Lead Intake (same person, same inquiry: no new deal).</em></p>',
  ].join('');
}

export function createNoteRequest(html, contactId, dealId, timestamp) {
  const associations = [assoc(contactId, ASSOC.NOTE_TO_CONTACT)];
  if (dealId) associations.push(assoc(dealId, ASSOC.NOTE_TO_DEAL));
  return {
    service: 'hubspot', method: 'POST', url: `${HUBSPOT_API}/crm/v3/objects/notes`,
    body: { properties: { hs_timestamp: timestamp ?? new Date().toISOString(), hs_note_body: html }, associations },
  };
}
