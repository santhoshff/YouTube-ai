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

module.exports = { checkPasscode, sign, verify, normalize };
