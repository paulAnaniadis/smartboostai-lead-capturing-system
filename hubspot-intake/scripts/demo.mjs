// Demo scenarios for the walkthrough video. Each one sends real requests to the live endpoints,
// exactly as the website form and Meta would.
//
// Settings (environment variables):
//   WEBSITE_URL           n8n production URL of the "Intake · 2 Website form" webhook
//   WEBSITE_SECRET        value of the "Intake website secret" credential
//   WEBSITE_SECRET_HEADER header name of that credential (default X-Intake-Secret)
//   WHATSAPP_URL          URL of the intake-whatsapp Edge Function
//   META_APP_SECRET       Meta app secret (signs the WhatsApp request like Meta does)
//   WA_PHONE_NUMBER_ID    the test number's phone_number_id
//
// Usage:  node hubspot-intake/scripts/demo.mjs <scenario>     (no argument: list scenarios)

import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ACMA fictional mobile range (0491 570 xxx): safe to show on video, not one of our placeholders.
const SARAH_PHONE_LOCAL = '0491 570 156';
const SARAH_WA_ID = '61491570156';

export function signMeta(raw, secret) {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export function whatsAppBody(messages, { phoneNumberId, waId, name, now = Date.now() }) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'demo-waba',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
          contacts: [{ wa_id: waId, profile: { name } }],
          messages: messages.map((text, i) => ({
            id: `wamid.demo.${randomUUID()}`, from: waId, type: 'text',
            timestamp: String(Math.floor(now / 1000) + i), text: { body: text },
          })),
        },
      }],
    }],
  };
}

function env(name, fallback) {
  const v = (process.env[name] ?? fallback ?? '').trim();
  if (!v) throw new Error(`Set ${name} first.`);
  return v;
}

async function postWebsite(fields) {
  const res = await fetch(env('WEBSITE_URL'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [env('WEBSITE_SECRET_HEADER', 'X-Intake-Secret')]: env('WEBSITE_SECRET') },
    body: JSON.stringify(fields),
  });
  return `website → HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
}

async function postWhatsApp(messages, who) {
  const raw = JSON.stringify(whatsAppBody(messages, { phoneNumberId: env('WA_PHONE_NUMBER_ID'), ...who }));
  const res = await fetch(env('WHATSAPP_URL'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signMeta(raw, env('META_APP_SECRET')) },
    body: raw,
  });
  return `whatsapp → HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
}

export const SCENARIOS = {
  '1': {
    title: 'New website lead, high priority → contact + deal + Slack + reply draft',
    run: () => postWebsite({
      name: 'Sarah Mitchell', email: 'sarah@brightdental.example', phone: SARAH_PHONE_LOCAL,
      company: 'Bright Dental Clinics',
      message: 'Hi, we run 4 dental clinics in Brisbane and want to automate patient follow-ups. '
        + 'We have budget approved and would like to start this month. Can we book a call this week?',
    }),
  },
  '2': {
    title: 'Same person on WhatsApp, no email → SAME contact, note on the open deal, no new deal',
    run: () => postWhatsApp([
      'Hi, Sarah from Bright Dental here',
      'Just following up on the form I sent earlier, is Thursday 2pm ok for the call?',
    ], { waId: SARAH_WA_ID, name: 'Sarah M' }),
  },
  '3': {
    title: 'Double submit (two clicks at the same moment) → stored once',
    run: async () => {
      const form = {
        name: 'James Carter', email: 'james@coastalphysio.example', company: 'Coastal Physio',
        message: 'Interested in your lead automation for our 2 physio clinics. What does it cost?',
      };
      return (await Promise.all([postWebsite(form), postWebsite(form)])).join('\n');
    },
  },
  '4': {
    title: 'Spam / SEO pitch → classified irrelevant, ignored (nothing in HubSpot)',
    run: () => postWebsite({
      name: 'Rank Boost Team', email: 'outreach@rankboost-seo.example',
      message: 'Dear website owner, we can get your site to #1 on Google in 30 days. Reply for our SEO packages!',
    }),
  },
  '5': {
    title: 'Existing customer with a service issue → service inquiry, no Slack, reply draft',
    run: () => postWebsite({
      name: 'Emma Nguyen', email: 'emma@harbourlegal.example', company: 'Harbour Legal',
      message: 'Hi, the weekly report email stopped arriving since Monday. Can someone take a look?',
    }),
  },
  '6': {
    title: 'Email from a different address, phone in the signature → same contact as Sarah (manual)',
    run: async () => [
      'Send this email by hand to the connected Gmail inbox, from any address you own:',
      '',
      '  Subject: Pricing for 4 clinics',
      '  Body:    Hi, could you send the pricing for 4 locations before our call?',
      '           Thanks,',
      `           Sarah Mitchell | Bright Dental Clinics | ${SARAH_PHONE_LOCAL}`,
      '',
      'Expected (within ~2 minutes): matched to Sarah by phone, the new address added to her contact,',
      'a follow-up note on her open deal, no new deal, a reply draft in the same Gmail thread.',
    ].join('\n'),
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const key = process.argv[2];
  const scenario = SCENARIOS[key];
  if (!scenario) {
    console.log('Scenarios:');
    for (const [k, s] of Object.entries(SCENARIOS)) console.log(`  ${k}  ${s.title}`);
    process.exit(key ? 1 : 0);
  }
  try {
    console.log(`Scenario ${key}: ${scenario.title}`);
    console.log(await scenario.run());
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
