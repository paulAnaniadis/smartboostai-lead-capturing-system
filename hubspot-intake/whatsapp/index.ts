// Supabase Edge Function: WhatsApp webhook for Lead Intake.
// Deploy:  supabase functions deploy intake-whatsapp --no-verify-jwt
//          (or paste whatsapp/dashboard.ts in the Supabase dashboard, see docs)
// Secrets: META_APP_SECRET, META_VERIFY_TOKEN, WHATSAPP_PHONE_NUMBER_ID (optional filter)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY already exist in the Edge Functions environment.
import { handleWhatsAppWebhook } from './handler.js';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

async function capture(ev: { external_id: string; sender: string; occurred_at: string; payload: unknown }) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/intake_capture_whatsapp`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_external_id: ev.external_id, p_sender: ev.sender, p_occurred_at: ev.occurred_at, p_payload: ev.payload }),
  });
  // Not ok → the handler answers 500 → Meta retries. The capture is idempotent (wamid).
  if (!res.ok) throw new Error(`capture ${res.status}: ${await res.text()}`);
}

Deno.serve((req) => handleWhatsAppWebhook(req, {
  appSecret: (Deno.env.get('META_APP_SECRET') ?? '').trim(),
  verifyToken: (Deno.env.get('META_VERIFY_TOKEN') ?? '').trim(),
  phoneNumberId: (Deno.env.get('WHATSAPP_PHONE_NUMBER_ID') ?? '').trim() || undefined,
  capture,
}));
