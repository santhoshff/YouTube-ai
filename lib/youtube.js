/* YouTube: connect your channel once, then upload an approved video.
   Nothing here decides WHEN to post. The handler only calls upload() after all five gates pass
   and you tapped Post now. Videos go up as private unless YOUTUBE_PRIVACY says otherwise
   (Google also keeps uploads private until a project passes its audit). */
'use strict';

const ytTools = require('../yt-tools.js');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const THUMB_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';
const CHANNEL_URL = 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true';
const SCOPE = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
const MAX_BYTES = 256 * 1024 * 1024; // the 60 second function limit is the real ceiling
const MAX_THUMB_BYTES = 2 * 1024 * 1024; // YouTube custom thumbnail limit

const configured = env => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const uploadOn = env => String(env.YOUTUBE_UPLOAD || '').toLowerCase() === 'on';
const privacyOf = env => ['private', 'unlisted', 'public'].indexOf(String(env.YOUTUBE_PRIVACY || '').toLowerCase()) > -1 ? String(env.YOUTUBE_PRIVACY).toLowerCase() : 'private';
const redirectUri = env => String(env.PUBLIC_URL || 'https://reelworks-teal.vercel.app').replace(/\/+$/, '') + '/api/youtube';
const isValidVideoId = id => /^[A-Za-z0-9_-]{3,20}$/.test(String(id || '').trim());
const cleanCategoryId = id => ytTools.YOUTUBE_CATEGORIES.some(c => c.id === String(id)) ? String(id) : '28';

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
  try { u = new URL(String(link || '').trim()); } catch (e) { throw new Error('The video needs to be a link that starts with https://'); }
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
  let url = safeSourceUrl(ytTools.normalizeVideoUrl(link));
  for (let hop = 0; hop < 5; hop++) {
    let res;
    try { res = await fetchImpl(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined }); }
    catch (e) { throw new Error('Could not open the video link.'); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = safeSourceUrl(new URL(res.headers.get('location'), url).toString());
      continue;
    }
    if (!res.ok) throw new Error('The video link answered with status ' + res.status + '.');
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type && !/^(video\/|application\/octet-stream|binary\/octet-stream)/.test(type)) {
      throw new Error('That link returned a web page (' + type + '), not a video file. For Google Drive or Dropbox, set sharing to Anyone with the link, or use a direct .mp4 link.');
    }
    const len = Number(res.headers.get('content-length'));
    if (!Number.isFinite(len) || len <= 0) throw new Error('The video link does not say how big the file is. Use a direct download link.');
    if (len > maxBytes) throw new Error('The video is ' + Math.round(len / 1048576) + ' MB. The limit here is ' + Math.round(maxBytes / 1048576) + ' MB.');
    return { body: res.body, length: len, type: type.startsWith('video/') ? type : 'video/mp4' };
  }
  throw new Error('The video link redirected too many times.');
}

async function openImageSource(fetchImpl, link, maxBytes) {
  let url = safeSourceUrl(ytTools.normalizeVideoUrl(link));
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try { res = await fetchImpl(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined }); }
    catch (e) { throw new Error('Could not open the thumbnail link.'); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = safeSourceUrl(new URL(res.headers.get('location'), url).toString());
      continue;
    }
    if (!res.ok) throw new Error('The thumbnail link answered with status ' + res.status + '.');
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\/(jpeg|jpg|png|webp)$/.test(type)) {
      throw new Error('The thumbnail must be a direct JPEG, PNG, or WebP image link.');
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('The thumbnail image is empty.');
    if (buf.length > maxBytes) throw new Error('The thumbnail is larger than 2 MB.');
    return { buffer: buf, type: type === 'image/jpg' ? 'image/jpeg' : type };
  }
  throw new Error('The thumbnail link redirected too many times.');
}

async function setThumbnail(fetchImpl, access, videoId, thumbUrl, maxBytes) {
  if (!isValidVideoId(videoId)) return { ok: false, message: 'Invalid video ID for thumbnail.' };
  try {
    const img = await openImageSource(fetchImpl, thumbUrl, maxBytes || MAX_THUMB_BYTES);
    const res = await fetchImpl(THUMB_URL + '?videoId=' + encodeURIComponent(videoId) + '&uploadType=media', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + access, 'content-type': img.type, 'content-length': String(img.buffer.length) },
      body: img.buffer,
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
    if (!res.ok) return { ok: false, message: 'YouTube refused the thumbnail (' + res.status + '). Make sure your channel is verified for custom thumbnails.' };
    return { ok: true, message: 'Custom thumbnail uploaded.' };
  } catch (e) {
    return { ok: false, message: String(e && e.message || 'Thumbnail upload failed.') };
  }
}

async function videoStats(fetchImpl, access, ids) {
  const clean = [...new Set((ids || []).map(x => String(x || '').trim()).filter(isValidVideoId))];
  const out = [];
  for (let i = 0; i < clean.length; i += 50) {
    const batch = clean.slice(i, i + 50);
    const url = VIDEOS_URL + '?part=statistics,status&id=' + encodeURIComponent(batch.join(','));
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { authorization: 'Bearer ' + access },
        signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
      });
    } catch (e) {
      throw new Error('Could not reach YouTube to read video stats.');
    }
    let b = {};
    try { b = await res.json(); } catch (e) { /* empty */ }
    if (!res.ok) {
      const why = (b.error && b.error.message) || '';
      throw new Error('YouTube refused to read video stats (' + res.status + (why ? ': ' + why.slice(0, 120) : '') + ').');
    }
    (b.items || []).forEach(item => {
      const st = item.statistics || {};
      const status = item.status || {};
      if (!isValidVideoId(item.id)) return;
      out.push({
        id: String(item.id),
        views: Math.max(0, Math.round(Number(st.viewCount) || 0)),
        likes: Math.max(0, Math.round(Number(st.likeCount) || 0)),
        comments: Math.max(0, Math.round(Number(st.commentCount) || 0)),
        privacy: String(status.privacyStatus || '').toLowerCase(),
        uploadStatus: String(status.uploadStatus || '').toLowerCase(),
        publishAt: status.publishAt || null
      });
    });
  }
  return out;
}

/* Sends one video (or Short). If this throws, `maybePosted` tells the caller whether YouTube may have kept it anyway. */
async function upload(env, fetchImpl, job) {
  const maxBytes = job.maxBytes || MAX_BYTES;
  const prepared = ytTools.ensureShortsMeta({
    format: job.format,
    title: job.title,
    description: job.description,
    tags: job.tags
  });
  const title = prepared.title;
  if (!title) throw new Error('The video has no title.');
  const src = await openSource(fetchImpl, job.fileUrl, maxBytes);

  let publishAt = null;
  if (job.publishAt) {
    const dt = new Date(job.publishAt);
    if (isNaN(dt.getTime())) throw new Error('The scheduled publish time is invalid.');
    publishAt = dt.toISOString();
  }
  // YouTube Data API v3 requires privacyStatus: 'private' whenever status.publishAt is specified.
  const statusObj = publishAt
    ? { privacyStatus: 'private', publishAt: publishAt, selfDeclaredMadeForKids: false }
    : { privacyStatus: job.privacy || 'private', selfDeclaredMadeForKids: false };

  const meta = {
    snippet: {
      title: title,
      description: prepared.description,
      tags: prepared.tags,
      categoryId: cleanCategoryId(job.categoryId)
    },
    status: statusObj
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
  return {
    id: String(b.id),
    url: ytTools.youtubeUrlFor(b.id, prepared.format),
    format: prepared.format,
    privacy: (b.status && b.status.privacyStatus) || statusObj.privacyStatus,
    publishAt: (b.status && b.status.publishAt) || publishAt || null
  };
}

module.exports = {
  configured, uploadOn, privacyOf, redirectUri, consentUrl, exchangeCode, accessToken,
  channelName, safeSourceUrl, isValidVideoId, cleanCategoryId, videoStats, setThumbnail,
  upload, MAX_BYTES, MAX_THUMB_BYTES
};
