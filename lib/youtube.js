/* YouTube: connect your channel once, then upload an approved video.
   Nothing here decides WHEN to post. The handler only calls upload() after all five gates pass
   and you tapped Post now. Videos go up as private unless YOUTUBE_PRIVACY says otherwise
   (Google also keeps uploads private until a project passes its audit). */
'use strict';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const STATS_URL = 'https://www.googleapis.com/youtube/v3/videos';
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

/* Convert common share URLs (Google Drive / Dropbox) to direct download links before SSRF validation. */
function normalizeSourceUrl(link) {
  const raw = String(link || '').trim();
  let u;
  try { u = new URL(raw); } catch (e) { return raw; }
  const h = u.hostname.toLowerCase();
  if (h === 'drive.google.com' || h === 'www.drive.google.com') {
    const m = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,80})/);
    const id = m ? m[1] : u.searchParams.get('id');
    if (id && /^[a-zA-Z0-9_-]{10,80}$/.test(id)) {
      return 'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(id) + '&export=download&confirm=t';
    }
  }
  if (h === 'www.dropbox.com' || h === 'dropbox.com') {
    u.searchParams.set('dl', '1');
    return u.toString();
  }
  return raw;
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
  let url = safeSourceUrl(normalizeSourceUrl(link));
  for (let hop = 0; hop < 5; hop++) {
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

function formatForShort(title, description, tags) {
  let desc = clip(description, 4980);
  const tagList = [...new Set((tags || []).map(t => clip(t, 30)).filter(Boolean))];
  if (!/#shorts\b/i.test(title + ' ' + desc)) {
    desc = (desc ? desc + '\n\n' : '') + '#Shorts';
  }
  if (!tagList.some(t => /^shorts$/i.test(t))) {
    if (tagList.length >= 15) tagList[tagList.length - 1] = 'shorts';
    else tagList.push('shorts');
  }
  return { description: clip(desc, 5000), tags: tagList.slice(0, 15) };
}

function validPublishAt(iso, nowMs) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const ref = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (d.getTime() - ref < 2 * 60000) return null;
  return d.toISOString();
}

/* Sends one video or Short. Supports native YouTube publishAt scheduling when job.publishAt is in the future.
   If this throws, `maybePosted` tells the caller whether YouTube may have kept it anyway. */
async function upload(env, fetchImpl, job) {
  const maxBytes = job.maxBytes || MAX_BYTES;
  const title = clip(job.title, 100);
  if (!title) throw new Error('The video has no title.');
  const isShort = job.format === 'short';
  const baseDesc = clip(job.description, 5000);
  const baseTags = (job.tags || []).map(t => clip(t, 30)).filter(Boolean).slice(0, 15);
  const formatted = isShort ? formatForShort(title, baseDesc, baseTags) : { description: baseDesc, tags: baseTags };
  const categoryId = /^\d{1,3}$/.test(String(job.categoryId || '')) ? String(job.categoryId) : '28';
  const wantedPrivacy = ['private', 'unlisted', 'public'].indexOf(String(job.privacy || '').toLowerCase()) > -1
    ? String(job.privacy).toLowerCase()
    : 'private';
  const publishAt = validPublishAt(job.publishAt, job.nowMs);
  const status = {
    privacyStatus: publishAt ? 'private' : wantedPrivacy,
    selfDeclaredMadeForKids: false
  };
  if (publishAt) status.publishAt = publishAt;

  const src = await openSource(fetchImpl, job.fileUrl, maxBytes);
  const meta = {
    snippet: { title: title, description: formatted.description, tags: formatted.tags, categoryId: categoryId },
    status: status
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
  const url = isShort ? ('https://youtube.com/shorts/' + id) : ('https://youtu.be/' + id);
  if (publishAt) {
    return { id, url, privacy: 'scheduled', targetPrivacy: wantedPrivacy, publishAt: (b.status && b.status.publishAt) || publishAt };
  }
  return { id, url, privacy: (b.status && b.status.privacyStatus) || meta.status.privacyStatus };
}

/* Fetch live views, likes, comments, and publish status for up to 50 IDs per API call (1 quota unit/batch). */
async function fetchVideoStats(fetchImpl, access, videoIds) {
  const ids = [...new Set((videoIds || []).map(x => String(x || '').trim()).filter(x => /^[a-zA-Z0-9_-]{6,20}$/.test(x)))];
  if (!ids.length) return [];
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const url = STATS_URL + '?part=statistics,status&id=' + encodeURIComponent(batch.join(','));
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { authorization: 'Bearer ' + access },
        signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined
      });
    } catch (e) { throw new Error('Could not reach YouTube to sync video stats.'); }
    if (!res.ok) throw new Error('YouTube stats answered with status ' + res.status + '.');
    const b = await res.json();
    (b.items || []).forEach(item => {
      const st = item.statistics || {};
      const status = item.status || {};
      out.push({
        id: String(item.id),
        views: Math.max(0, Number(st.viewCount) || 0),
        likes: Math.max(0, Number(st.likeCount) || 0),
        comments: Math.max(0, Number(st.commentCount) || 0),
        privacyStatus: String(status.privacyStatus || ''),
        uploadStatus: String(status.uploadStatus || ''),
        publishAt: status.publishAt || null
      });
    });
  }
  return out;
}

module.exports = {
  configured, uploadOn, privacyOf, redirectUri, consentUrl, exchangeCode, accessToken,
  channelName, normalizeSourceUrl, safeSourceUrl, formatForShort, validPublishAt, upload, fetchVideoStats, MAX_BYTES
};
