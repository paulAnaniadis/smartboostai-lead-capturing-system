// WhatsApp Cloud API webhook receiver for Lead Intake.
// It does ONE thing: verify Meta's signature and store each incoming message as received
// (raw first). Classification happens later, in n8n. It runs as a Supabase Edge Function,
// independent of the n8n server: WhatsApp has no API to fetch messages that were missed,
// so the receiver must stay up even when n8n is down for maintenance.
//
// Signature check, verification handshake and payload parsing are the ones already tested
// in supabase/functions/meta-webhook/handler.js.
import { handleMetaWebhook } from '../../supabase/functions/meta-webhook/handler.js';

/**
 * @param {Request} req
 * @param {{ appSecret: string, verifyToken: string, phoneNumberId?: string,
 *           capture: (ev: {external_id: string, sender: string, occurred_at: string, payload: object}) => Promise<void> }} deps
 */
export function handleWhatsAppWebhook(req, { appSecret, verifyToken, phoneNumberId, capture }) {
  return handleMetaWebhook(req, {
    appSecret,
    verifyToken,
    async capture(ev) {
      if (ev.channel !== 'whatsapp') return;                       // Lead Ads etc.: not ours
      if (ev.payload?.direction !== 'in') return;                  // our own replies (echoes)
      if (phoneNumberId && ev.recipient !== phoneNumberId) return; // another number on the same app
      const from = String(ev.payload?.message?.from ?? '').replace(/\D/g, '');
      if (!from) return;
      await capture({ external_id: ev.external_id, sender: from, occurred_at: ev.occurred_at, payload: ev.payload });
    },
  });
}
