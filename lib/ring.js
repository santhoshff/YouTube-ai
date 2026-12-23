/* Free open-source Manager Ring via ntfy.sh (no API key or telecom fees required).
   Sends a high-priority push notification to the user's phone that opens the
   in-app Voice Manager call screen (#call=<id>) for final approval. */
'use strict';

const NTFY_URL = 'https://ntfy.sh';

function cleanTopic(t) {
  const s = String(t || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return s.length >= 6 ? s.slice(0, 64) : '';
}

function topicOf(env, state) {
  const fromEnv = cleanTopic(env && env.NTFY_TOPIC);
  const fromState = cleanTopic(state && state.settings && state.settings.ringTopic);
  return fromState || fromEnv;
}

function configured(env, state) {
  return !!topicOf(env, state);
}

async function send(env, state, fetchImpl, info) {
  const topic = topicOf(env, state);
  if (!topic) throw new Error('Free Manager Ring topic is not set up.');
  const base = String((env && env.PUBLIC_URL) || 'https://reelworks-teal.vercel.app').replace(/\/+$/, '');
  const callUrl = info && info.id ? (base + '/#call=' + encodeURIComponent(String(info.id))) : base;
  const title = (info && info.test)
    ? 'Reelworks Manager (Test Ring)'
    : 'Meera (Reelworks Manager) calling';
  const msg = (info && info.test)
    ? 'Your Free Manager Ring is connected. Tap to open Reelworks.'
    : 'Video #' + info.id + ': "' + String(info.title || '').slice(0, 100) + '" is ready for your final approval' +
      (info.plannedText ? ' (' + info.plannedText + ')' : '') + '. Tap to answer.';

  let res;
  try {
    res = await fetchImpl(NTFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        topic,
        title,
        message: msg,
        priority: 5,
        tags: ['telephone_receiver', 'movie_camera'],
        click: callUrl,
        actions: [
          { action: 'view', label: 'Answer Call', url: callUrl, clear: true }
        ]
      }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
    });
  } catch (e) {
    throw new Error('Could not reach ntfy.sh.');
  }
  if (!res.ok) throw new Error('ntfy.sh answered with status ' + res.status + '.');
  return { ok: true, topic, url: callUrl };
}

module.exports = { cleanTopic, topicOf, configured, send };
