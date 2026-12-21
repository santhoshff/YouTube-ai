/* Checks the outside services from the server, where the network allows it.
   It answers only with yes/no, counts, status codes and short error text with any key removed.
   Used by /api/health?probe=<token>. Never returns a key, a number or a transcript. */
'use strict';

const { thinkingFor, FALLBACK_MODELS } = require('../agents/agents.js');
const G_BASE = 'https://generativelanguage.googleapis.com/v1beta/';
const E_BASE = 'https://api.elevenlabs.io/v1/';

function scrub(text, env) {
  let t = String(text == null ? '' : text);
  [env.GEMINI_API_KEY, env.ELEVENLABS_API_KEY, env.GOOGLE_CLIENT_SECRET].forEach(k => { if (k && k.length > 6) t = t.split(k).join('***'); });
  return t.replace(/\s+/g, ' ').slice(0, 220);
}

async function getJson(f, url, headers, method, body, timeoutMs) {
  let res;
  try {
    res = await f(url, { method: method || 'GET', headers: Object.assign({ 'content-type': 'application/json' }, headers), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || 15000) : undefined });
  } catch (e) { return { status: 0, error: 'network error' }; }
  let data = null;
  try { data = await res.json(); } catch (e) { /* not json */ }
  return { status: res.status, data };
}

async function gemini(env, f, model) {
  const out = { keySet: !!env.GEMINI_API_KEY, model };
  if (!out.keySet) return out;
  const h = { 'x-goog-api-key': env.GEMINI_API_KEY };
  const list = await getJson(f, G_BASE + 'models?pageSize=200', h);
  out.listStatus = list.status;
  if (list.status === 200 && list.data && Array.isArray(list.data.models)) {
    const names = list.data.models.filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0).map(m => String(m.name).replace(/^models\//, ''));
    out.modelAvailable = names.indexOf(model) >= 0;
    out.flashModels = names.filter(n => /flash/.test(n) && !/image|tts|live|audio|embedding|thinking|preview|exp/.test(n)).slice(0, 8);
  } else if (list.data && list.data.error) out.listError = scrub(list.data.error.message, env);
  const ask = async (m) => {
    const t0 = Date.now();
    const r = await getJson(f, G_BASE + 'models/' + encodeURIComponent(m) + ':generateContent', h, 'POST',
      { contents: [{ role: 'user', parts: [{ text: 'Reply with the single word ok.' }] }], generationConfig: Object.assign({ maxOutputTokens: 512 }, thinkingFor(m)) }, 40000);
    const parts = r.data && r.data.candidates && r.data.candidates[0] && r.data.candidates[0].content && r.data.candidates[0].content.parts;
    return { model: m, status: r.status, ms: Date.now() - t0, works: r.status === 200 && !!(parts && parts.length), error: r.status === 200 ? undefined : (r.error || (r.data && r.data.error ? scrub(r.data.error.message, env) : '')) };
  };
  const others = FALLBACK_MODELS.filter(m => m !== model);
  const results = await Promise.all([model].concat(others).map(ask));
  const main = results[0];
  out.generateStatus = main.status; out.generateMs = main.ms;
  if (main.works) out.generateWorks = true; else out.generateError = main.error;
  out.fallbacks = results.slice(1);
  return out;
}

async function elevenlabs(env, f) {
  const out = { keySet: !!env.ELEVENLABS_API_KEY, agentId: !!env.ELEVENLABS_AGENT_ID, phoneId: !!env.ELEVENLABS_PHONE_ID, myNumber: !!env.MY_PHONE, webhookSecret: !!env.ELEVENLABS_WEBHOOK_SECRET };
  if (!out.keySet) return out;
  const h = { 'xi-api-key': env.ELEVENLABS_API_KEY };
  const sub = await getJson(f, E_BASE + 'user/subscription', h);
  out.subscriptionStatus = sub.status;
  if (sub.status === 200 && sub.data) { out.tier = sub.data.tier || null; out.charactersLeft = Math.max(0, (sub.data.character_limit || 0) - (sub.data.character_count || 0)); }
  const nums = await getJson(f, E_BASE + 'convai/phone-numbers', h);
  out.phoneNumbersStatus = nums.status;
  if (nums.status === 200 && Array.isArray(nums.data)) out.phoneNumbers = nums.data.length;
  const ag = await getJson(f, E_BASE + 'convai/agents?page_size=30', h);
  out.agentsStatus = ag.status;
  if (ag.status === 200 && ag.data && Array.isArray(ag.data.agents)) out.agents = ag.data.agents.length;
  return out;
}

async function run(env, f, model) {
  return {
    gemini: await gemini(env, f, model),
    elevenlabs: await elevenlabs(env, f),
    youtube: { clientId: !!env.GOOGLE_CLIENT_ID, clientSecret: !!env.GOOGLE_CLIENT_SECRET, uploadEnabled: env.YOUTUBE_UPLOAD === 'on' }
  };
}

module.exports = { run, gemini, elevenlabs, scrub };
