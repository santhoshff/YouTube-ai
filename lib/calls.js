/* The manager's phone calls, through ElevenLabs.
   place() starts one outbound call. After the call, ElevenLabs sends a signed message to /api/hook
   with what you decided. The decision goes through the same gates as a tap: a call can give your OK
   or ask for a call-back, but it can never post anything and never stops a video for good. */
'use strict';
const crypto = require('crypto');

const CALL_URL = 'https://api.elevenlabs.io/v1/convai/twilio/outbound-call';

const configured = env => !!(env.ELEVENLABS_API_KEY && env.ELEVENLABS_AGENT_ID && env.ELEVENLABS_PHONE_ID && /^\+\d{8,15}$/.test(String(env.MY_PHONE || '')) && env.ELEVENLABS_WEBHOOK_SECRET);

function scrub(env, text) {
  let t = String(text || '');
  [env.ELEVENLABS_API_KEY, env.MY_PHONE, env.ELEVENLABS_WEBHOOK_SECRET].forEach(k => { if (k) t = t.split(k).join('[hidden]'); });
  return t.slice(0, 200);
}

async function place(env, fetchImpl, info) {
  let res;
  try {
    res = await fetchImpl(CALL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'xi-api-key': env.ELEVENLABS_API_KEY },
      body: JSON.stringify({
        agent_id: env.ELEVENLABS_AGENT_ID, agent_phone_number_id: env.ELEVENLABS_PHONE_ID, to_number: env.MY_PHONE,
        conversation_initiation_client_data: {
          dynamic_variables: {
            video_id: String(info.id), video_title: String(info.title || '').slice(0, 120),
            planned_time: String(info.plannedText || ''), gate_status: String(info.gateText || '')
          }
        }
      }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
    });
  } catch (e) { throw new Error('Could not reach ElevenLabs.'); }
  let b = {};
  try { b = await res.json(); } catch (e) { /* keep empty */ }
  if (!res.ok || b.success === false || !b.conversation_id) {
    const why = (b.detail && (b.detail.message || (typeof b.detail === 'string' ? b.detail : ''))) || b.message || '';
    throw new Error('The call could not start (' + res.status + (why ? ': ' + scrub(env, why) : '') + ').');
  }
  return { conversationId: String(b.conversation_id) };
}

/* Header looks like "t=1700000000,v0=abcdef...". The hash covers "<t>.<raw body>". */
function verifySignature(secret, header, rawBody, nowSec, toleranceSec) {
  if (!secret || typeof header !== 'string' || typeof rawBody !== 'string') return false;
  const parts = {};
  header.split(',').forEach(p => { const i = p.indexOf('='); if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v0) return false;
  if (Math.abs(nowSec - t) > (toleranceSec || 1800)) return false;
  const want = Buffer.from(crypto.createHmac('sha256', secret).update(t + '.' + rawBody).digest('hex'));
  const got = Buffer.from(parts.v0);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/* Reads what the manager recorded: decision (approve, wait, reject, none) and wait_minutes. */
function parseDecision(payload) {
  const d = payload && payload.data;
  if (!payload || payload.type !== 'post_call_transcription' || !d || typeof d.conversation_id !== 'string') return null;
  const results = (d.analysis && d.analysis.data_collection_results) || {};
  const val = k => { const r = results[k]; return r && typeof r === 'object' ? r.value : undefined; };
  let decision = String(val('decision') == null ? 'none' : val('decision')).trim().toLowerCase();
  if (['approve', 'wait', 'reject'].indexOf(decision) < 0) decision = 'none';
  const minutes = Math.round(Number(val('wait_minutes')));
  const vars = (d.conversation_initiation_client_data && d.conversation_initiation_client_data.dynamic_variables) || {};
  return {
    conversationId: d.conversation_id,
    videoId: Number(vars.video_id),
    decision: decision,
    minutes: Number.isFinite(minutes) ? minutes : null
  };
}

module.exports = { configured, place, verifySignature, parseDecision };
