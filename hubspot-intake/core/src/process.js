// The "Process" workflow in two pure steps around the single OpenAI call:
//   prepareUnit(unit)               → ignore (automated mail) | classify (the OpenAI request)
//   afterClassification(unit, resp) → ingest | review | ignore | failed (transient, retry)

import { unitText, automatedReason } from './text.js';
import { classificationRequest, parseClassification, isTransientStatus, AiOutputError } from './ai.js';
import { decide } from './decide.js';

export const OPENAI_CHAT = 'https://api.openai.com/v1/chat/completions';

export function prepareUnit(unit) {
  const cfg = unit.settings ?? {};
  const auto = automatedReason(unit, cfg);
  if (auto) return { action: 'ignore', reason: `automated: ${auto}` };
  const content = unitText(unit);
  if (!content.text.trim() && !content.subject) return { action: 'review', kind: 'no_identifier', note: 'empty message' };
  return { action: 'classify', request: classificationRequest(unit, content, cfg) };
}

/**
 * @param {object} unit     a row of intake.claim_units
 * @param {{statusCode?: number, body?: any, error?: any}} response the OpenAI HTTP response (full response)
 */
export function afterClassification(unit, response) {
  const status = response?.statusCode;
  if (response?.error && status == null) {
    return { action: 'failed', note: `OpenAI unreachable: ${JSON.stringify(response.error).slice(0, 300)}` };
  }
  if (status !== 200) {
    const note = `OpenAI HTTP ${status}: ${JSON.stringify(response?.body ?? '').slice(0, 300)}`;
    // 400/401/404 = wrong model name, key or request. Still "failed" (retried with backoff, so the
    // backlog clears by itself once the key/model is fixed), but someone must know now: alert.
    return { action: 'failed', note, alert: !isTransientStatus(status) };
  }
  let ai;
  try {
    ai = parseClassification(response);
  } catch (err) {
    if (err instanceof AiOutputError) return { action: 'review', kind: 'ai_invalid', note: err.message };
    throw err;
  }
  const d = decide(unit, ai, unit.settings ?? {});
  return { ...d, classification: ai };
}
