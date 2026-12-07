// Creates the two HubSpot custom properties Lead Intake needs (once per HubSpot account):
//   contacts.intake_contact_id  (unique)  links a HubSpot contact to our contact
//   deals.intake_inquiry_id     (unique)  links a HubSpot deal to our inquiry
// "Unique value" makes HubSpot itself refuse a second contact/deal for the same id, so even a
// crash at the worst moment cannot create a duplicate.
//
// Usage (the token of a HubSpot private app, scopes listed in the setup guide):
//   HUBSPOT_TOKEN=pat-... node hubspot-intake/scripts/hubspot-setup.mjs
//   (PowerShell:  $env:HUBSPOT_TOKEN="pat-..."; node hubspot-intake/scripts/hubspot-setup.mjs)
// Safe to run again: an existing property is reported, not changed.

import { fileURLToPath } from 'node:url';

const API = 'https://api.hubapi.com';

export const PROPERTIES = [
  { object: 'contacts', body: { name: 'intake_contact_id', label: 'Lead Intake contact id', type: 'string', fieldType: 'text',
    groupName: 'contactinformation', hasUniqueValue: true, description: 'Set by the Lead Intake automation. Do not edit.' } },
  { object: 'deals', body: { name: 'intake_inquiry_id', label: 'Lead Intake inquiry id', type: 'string', fieldType: 'text',
    groupName: 'dealinformation', hasUniqueValue: true, description: 'Set by the Lead Intake automation. Do not edit.' } },
];

export async function setup(token, fetchFn = fetch) {
  const results = [];
  for (const { object, body } of PROPERTIES) {
    const res = await fetchFn(`${API}/crm/v3/properties/${object}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status === 201) results.push(`${object}.${body.name}: created`);
    else if (res.status === 409) results.push(`${object}.${body.name}: already exists`);
    else throw new Error(`${object}.${body.name}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const token = (process.env.HUBSPOT_TOKEN ?? '').trim();
  if (!token) {
    console.error('Set HUBSPOT_TOKEN first (the private app access token).');
    process.exit(1);
  }
  try {
    for (const line of await setup(token)) console.log(line);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
