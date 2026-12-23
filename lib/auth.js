/* Passcode check and signed session tokens. Pure Node, no packages.
   A token is "expiry.mac". The mac is made with a key built from APP_SECRET and the passcode,
   so changing the passcode signs everyone out. */
'use strict';
const crypto = require('crypto');

const DAY = 86400000;

function digest(s) { return crypto.createHash('sha256').update(String(s)).digest(); }

/* Spaces, dashes and capitals do not matter when you type the passcode on a phone. */
function normalize(s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/[\s-]+/g, ''); }

function checkPasscode(env, given) {
  if (!env.ADMIN_PASSCODE) return false;
  return crypto.timingSafeEqual(digest(normalize(given)), digest(normalize(env.ADMIN_PASSCODE)));
}

function key(env) {
  return crypto.createHmac('sha256', String(env.APP_SECRET)).update('session|' + normalize(env.ADMIN_PASSCODE)).digest();
}

function mac(env, payload) { return crypto.createHmac('sha256', key(env)).update(payload).digest('base64url'); }

function sign(env, nowMs, days) {
  const exp = String(nowMs + (days || 30) * DAY);
  return exp + '.' + mac(env, exp);
}

function verify(env, token, nowMs) {
  if (!env.APP_SECRET || !env.ADMIN_PASSCODE) return false;
  if (typeof token !== 'string' || token.length > 200) return false;
  const i = token.indexOf('.');
  if (i < 1) return false;
  const exp = token.slice(0, i);
  if (!/^\d{10,16}$/.test(exp) || Number(exp) < nowMs) return false;
  const want = Buffer.from(mac(env, exp));
  const got = Buffer.from(token.slice(i + 1));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/* A fixed token for the provider check on /api/health. Only someone who knows APP_SECRET can make it. */
function probeToken(env) {
  if (!env.APP_SECRET) return '';
  return crypto.createHmac('sha256', String(env.APP_SECRET)).update('probe').digest('hex').slice(0, 24);
}
function checkProbe(env, given) {
  const want = probeToken(env);
  if (!want || typeof given !== 'string' || given.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

/* Locks a small secret (the YouTube refresh token) before it goes into the database.
   AES-256-GCM, key made from APP_SECRET only. The database alone cannot read it. */
function sealKey(env) { return crypto.createHmac('sha256', String(env.APP_SECRET)).update('seal').digest(); }

function seal(env, text) {
  if (!env.APP_SECRET) throw new Error('APP_SECRET is missing.');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(env), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return 'v1.' + [iv, c.getAuthTag(), enc].map(b => b.toString('base64url')).join('.');
}

function unseal(env, blob) {
  try {
    const p = String(blob || '').split('.');
    if (p.length !== 4 || p[0] !== 'v1') return null;
    const [iv, tag, enc] = p.slice(1).map(x => Buffer.from(x, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(env), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch (e) { return null; }
}

/* A short-lived signed value for the Google sign-in round trip, so only a sign-in we started can finish. */
function stateMac(env, body) { return crypto.createHmac('sha256', sealKey(env)).update('oauth|' + body).digest('base64url'); }
function makeOauthState(env, nowMs, minutes) {
  const body = (nowMs + (minutes || 10) * 60000) + '.' + crypto.randomBytes(8).toString('base64url');
  return body + '.' + stateMac(env, body);
}
function checkOauthState(env, given, nowMs) {
  if (!env.APP_SECRET || typeof given !== 'string' || given.length > 120) return false;
  const p = given.split('.');
  if (p.length !== 3 || !/^\d{10,16}$/.test(p[0]) || Number(p[0]) < nowMs) return false;
  const want = Buffer.from(stateMac(env, p[0] + '.' + p[1])), got = Buffer.from(p[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function checkCron(env, given) {
  const secret = String((env && env.CRON_SECRET) || '');
  if (!secret || typeof given !== 'string' || !given) return false;
  const a = digest(given), b = digest(secret);
  return crypto.timingSafeEqual(a, b);
}

module.exports = { checkPasscode, sign, verify, normalize, probeToken, checkProbe, checkCron, seal, unseal, makeOauthState, checkOauthState };
