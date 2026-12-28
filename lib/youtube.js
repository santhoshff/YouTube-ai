/* YouTube: connect your channel once, then upload an approved video.
   Nothing here decides WHEN to post. The handler only calls upload() after all five gates pass
   and you tapped Post now. Videos go up as private unless YOUTUBE_PRIVACY says otherwise
   (Google also keeps uploads private until a project passes its audit). */
'use strict';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const CHANNEL_URL = 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true';
const SCOPE = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
const MAX_BYTES = 256 * 1024 * 1024; // the 60 second function limit is the real ceiling

const configured = env => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const uploadOn = env => String(env.YOUTUBE_UPLOAD || '').toLowerCase() === 'on';
const privacyOf = env => ['private', 'unlisted', 'public'].indexOf(String(env.YOUTUBE_PRIVACY || '').toLowerCase()) > -1 ? String(env.YOUTUBE_PRIVACY).toLowerCase() : 'private';
const redirectUri = env => String(env.PUBLIC_URL || 'https://reelworks-teal.vercel.app').replace(/\/+$/, '') + '/api/youtube';

function consentUrl(env, state) {
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(env), response_type: 'code',
    scope: SCOPE, access_type: 'offline', prompt: 'consent', state: state
  });
  return AUTH_URL + '?' + q.toString();
}

function scrub(env, text) {
  let t = String(text || '');
  [env.GOOGLE_CLIENT_SECRET, env.GOOGLE_CLIENT_ID].forEach(k => { if (k) t = t.split(k).join('[key]'); });
  return t.slice(0, 200);
}

async function tokenCall(env, fetchImpl, params) {
  let res;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(Object.assign({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }, params)).toString(),
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
  } catch (e) { throw new Error('Could not reach Google.'); }
  let b = {};
  try { b = await res.json(); } catch (e) { /* keep empty */ }
  if (!res.ok) {
    if (b.error === 'invalid_grant') throw Object.assign(new Error('Google no longer accepts the saved sign-in. Connect YouTube again.'), { reconnect: true });
    throw new Error('Google refused the sign-in (' + scrub(env, b.error_description || b.error || res.status) + ').');
  }
  return b;
}

async function exchangeCode(env, fetchImpl, code) {
  const b = await tokenCall(env, fetchImpl, { grant_type: 'authorization_code', code: code, redirect_uri: redirectUri(env) });
  if (!b.refresh_token) throw new Error('Google did not give a lasting sign-in. Remove Reelworks at myaccount.google.com/permissions, then connect again.');
  return { refreshToken: b.refresh_token, accessToken: b.access_token };
}

async function accessToken(env, fetchImpl, refreshToken) {
  const b = await tokenCall(env, fetchImpl, { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (!b.access_token) throw new Error('Google gave no access token.');
  return b.access_token;
}

async function channelName(fetchImpl, access) {
  try {
    const res = await fetchImpl(CHANNEL_URL, { headers: { authorization: 'Bearer ' + access }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
    if (!res.ok) return '';
    const b = await res.json();
    return String(b.items && b.items[0] && b.items[0].snippet && b.items[0].snippet.title || '').slice(0, 80);
  } catch (e) { return ''; }
}

/* Only public https links. Stops the server being pointed at itself or at private networks. */
function safeSourceUrl(link) {
  let u;
  try { u = new URL(String(link || '').trim()); } catch (e) { throw new Error('The video needs to be a link that starts with https://');}
  const h = u.hostname.toLowerCase();
  if (u.protocol !== 'https:') throw new Error('The video link must start with https://');
  if (u.username || u.password) throw new Error('The video link must not contain a password.');
  if (u.port && u.port !== '443') throw new Error('The video link must use the normal https port.');
  const bad = h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || h.startsWith('[');
  if (bad) throw new Error('The video link must be a public web address, not an IP address or a local one.');
  return u;
}

async function openSource(fetchImpl, link, maxBytes) {
  let url = safeSourceUrl(link);
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try { res = await fetchImpl(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined }); }
    catch (e) { throw new Error('Could not open the video link.'); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = safeSourceUrl(new URL(res.headers.get('location'), url).toString());
      continue;
    }
    if (!res.ok) throw new Error('The video link answered with status ' + res.status + '.');
    const len = Number(res.headers.get('content-length'));
    if (!Number.isFinite(len) || len <= 0) throw new Error('The video link does not say how big the file is. Use a direct download link.');
    if (len > maxBytes) throw new Error('The video is ' + Math.round(len / 1048576) + ' MB. The limit here is ' + Math.round(maxBytes / 1048576) + ' MB.');
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type && !/^(video\/|application\/octet-stream|binary\/octet-stream)/.test(type)) throw new Error('That link is a web page, not a video file. Use a direct download link.');
    return { body: res.body, length: len, type: type.startsWith('video/') ? type : 'video/mp4' };
  }
  throw new Error('The video link redirected too many times.');
}

const clip = (s, n) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);

function prepareShortMeta(job) {
  const title = clip(job.title, 100);
  let description = clip(job.description, 5000);
  const rawTags = Array.isArray(job.tags) ? job.tags : [];
  const tags = [];
  const seen = new Set();
  rawTags.forEach(t => {
    const c = clip(t, 30);
    if (c && !seen.has(c.toLowerCase())) { seen.add(c.toLowerCase()); tags.push(c); }
  });
  const isShort = job.format === 'short' || job.kind === 'short';
  if (isShort) {
    if (!/#shorts\b/i.test(title + ' ' + description)) {
      const suffix = description ? '\n\n#Shorts' : '#Shorts';
      description = (description.slice(0, Math.max(0, 5000 - suffix.length)) + suffix).trim();
    }
    if (!seen.has('shorts') && tags.length < 15) {
      tags.push('Shorts');
    }
  }
  const catRaw = String(job.categoryId || '').trim();
  const categoryId = /^\d{1,3}$/.test(catRaw) ? catRaw : '28';
  return { title, description, tags: tags.slice(0, 15), categoryId, isShort };
}

/* Sends one video. If this throws, `maybePosted` tells the caller whether YouTube may have kept it anyway. */
async function upload(env, fetchImpl, job) {
  const maxBytes = job.maxBytes || MAX_BYTES;
  const prep = prepareShortMeta(job);
  if (!prep.title) throw new Error('The video has no title.');
  const src = await openSource(fetchImpl, job.fileUrl, maxBytes);
  const meta = {
    snippet: { title: prep.title, description: prep.description, tags: prep.tags, categoryId: prep.categoryId },
    status: { privacyStatus: job.privacy || 'private', selfDeclaredMadeForKids: false }
  };
  let init;
  try {
    init = await fetchImpl(UPLOAD_URL + '?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + job.accessToken, 'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-length': String(src.length), 'x-upload-content-type': src.type
      },
      body: JSON.stringify(meta),
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
  } catch (e) { throw new Error('Could not reach YouTube.'); }
  if (!init.ok) {
    let why = ''; try { const b = await init.json(); why = b.error && (b.error.message || (b.error.errors && b.error.errors[0] && b.error.errors[0].reason)) || ''; } catch (e) { /* none */ }
    if (init.status === 403 && /quota/i.test(why)) throw new Error('YouTube says the daily upload quota is used up. Try again tomorrow.');
    throw new Error('YouTube refused to start the upload (' + init.status + (why ? ': ' + scrub(env, why) : '') + ').');
  }
  const where = init.headers.get('location');
  if (!where || !/^https:\/\/[a-z0-9.-]*googleapis\.com\//i.test(where)) throw new Error('YouTube gave no place to send the file.');

  let done;
  try {
    done = await fetchImpl(where, {
      method: 'PUT', headers: { 'content-length': String(src.length), 'content-type': src.type },
      body: src.body, duplex: 'half'
    });
  } catch (e) {
    throw Object.assign(new Error('The connection broke while sending the video. It may or may not have reached YouTube.'), { maybePosted: true });
  }
  let b = {};
  try { b = await done.json(); } catch (e) { /* maybe empty */ }
  if (!done.ok || !b.id) {
    // 5xx after the whole file was sent can still have created the video.
    const err = new Error('YouTube did not confirm the upload (' + done.status + ').');
    err.maybePosted = done.status >= 500;
    throw err;
  }
  const id = String(b.id);
  const url = prep.isShort ? ('https://youtube.com/shorts/' + id) : ('https://youtu.be/' + id);
  return { id, url, privacy: (b.status && b.status.privacyStatus) || meta.status.privacyStatus, format: prep.isShort ? 'short' : 'video' };
}

/* Best-effort custom thumbnail upload (JPEG/PNG up to 2 MB). Never fails the video upload. */
const THUMB_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const MAX_THUMB_BYTES = 2 * 1024 * 1024;

async function setThumbnail(env, fetchImpl, job) {
  try {
    if (!job || !job.videoId || !job.thumbUrl || !job.accessToken) return { ok: false, message: 'Missing thumbnail info.' };
    let url = safeSourceUrl(job.thumbUrl);
    let imgRes;
    for (let hop = 0; hop < 3; hop++) {
      imgRes = await fetchImpl(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
      if (imgRes.status >= 300 && imgRes.status < 400 && imgRes.headers.get('location')) {
        url = safeSourceUrl(new URL(imgRes.headers.get('location'), url).toString());
        continue;
      }
      break;
    }
    if (!imgRes || !imgRes.ok) return { ok: false, message: 'Could not open thumbnail image.' };
    const type = String(imgRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type !== 'image/jpeg' && type !== 'image/png') return { ok: false, message: 'Thumbnail must be a JPEG or PNG image.' };
    const len = Number(imgRes.headers.get('content-length'));
    if (Number.isFinite(len) && len > MAX_THUMB_BYTES) return { ok: false, message: 'Thumbnail exceeds YouTube 2 MB limit.' };
    const up = await fetchImpl(THUMB_URL + '?videoId=' + encodeURIComponent(String(job.videoId)) + '&uploadType=media', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + job.accessToken,
        'content-type': type
      },
      body: imgRes.body,
      duplex: 'half',
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
    if (!up.ok) return { ok: false, message: 'YouTube rejected thumbnail (' + up.status + '). Verify your channel for custom thumbnails.' };
    return { ok: true };
  } catch (e) {
    return { ok: false, message: scrub(env, e && e.message || 'Thumbnail upload failed.') };
  }
}

/* Pulls live views/likes/comments/privacy for posted YouTube IDs using the existing youtube.readonly scope. */
const VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';

async function fetchStats(env, fetchImpl, access, videoIds) {
  const cleanIds = [...new Set((videoIds || []).map(x => String(x || '').trim()).filter(x => /^[a-zA-Z0-9_-]{6,20}$/.test(x)))].slice(0, 50);
  if (!cleanIds.length) return {};
  let res;
  try {
    const q = new URLSearchParams({ part: 'statistics,status,snippet', id: cleanIds.join(',') });
    res = await fetchImpl(VIDEOS_URL + '?' + q.toString(), {
      headers: { authorization: 'Bearer ' + access },
      signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined
    });
  } catch (e) {
    throw new Error('Could not reach YouTube to sync views.');
  }
  let b = {};
  try { b = await res.json(); } catch (e) { /* keep empty */ }
  if (!res.ok) {
    const why = (b.error && b.error.message) || res.status;
    throw new Error('Could not read YouTube views (' + scrub(env, why) + ').');
  }
  const out = {};
  (Array.isArray(b.items) ? b.items : []).forEach(item => {
    if (!item || !item.id) return;
    const st = item.statistics || {};
    const status = item.status || {};
    const sn = item.snippet || {};
    out[String(item.id)] = {
      views: Math.max(0, Number(st.viewCount) || 0),
      likes: Math.max(0, Number(st.likeCount) || 0),
      comments: Math.max(0, Number(st.commentCount) || 0),
      privacy: status.privacyStatus ? String(status.privacyStatus) : '',
      publishedAt: sn.publishedAt ? String(sn.publishedAt) : ''
    };
  });
  return out;
}

module.exports = {
  configured, uploadOn, privacyOf, redirectUri, consentUrl, exchangeCode, accessToken, channelName,
  safeSourceUrl, prepareShortMeta, upload, setThumbnail, fetchStats, MAX_BYTES, MAX_THUMB_BYTES
};
