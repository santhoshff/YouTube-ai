/* YouTube: connect your channel once, then upload an approved video.
   Nothing here decides WHEN to post. The handler only calls upload() after all five gates pass
   and you tapped Post now. Videos go up as private unless YOUTUBE_PRIVACY says otherwise
   (Google also keeps uploads private until a project passes its audit). */
'use strict';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const THUMB_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';
const CHANNEL_URL = 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true';
const SCOPE = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
const MAX_BYTES = 256 * 1024 * 1024; // the 60 second function limit is the real ceiling
const MAX_THUMB_BYTES = 2 * 1024 * 1024; // YouTube Data API v3 thumbnails.set limit: 2 MB JPG/PNG
const ytTools = require('../yt-tools.js');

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

/* Converts common share links (Google Drive, Dropbox) into direct download links before fetching. */
function normalizeSourceUrl(link) {
  const raw = String(link || '').trim();
  let u;
  try { u = new URL(raw); } catch (e) { return raw; }
  const h = u.hostname.toLowerCase();
  if (h === 'drive.google.com') {
    const m = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const id = (m && m[1]) || u.searchParams.get('id');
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
  if (/(^|\.)(youtube\.com|youtu\.be)$/i.test(url.hostname)) {
    throw new Error('That is a YouTube page link, not a downloadable .mp4 file. Use a direct file, Google Drive, or Dropbox link.');
  }
  for (let hop = 0; hop < 4; hop++) {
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
      const hint = /drive\.(google|usercontent\.google)\.com/.test(url.hostname) ? ' Make sure Google Drive sharing is set to "Anyone with the link".' : '';
      throw new Error('That link is a web page, not a video file. Use a direct download link.' + hint);
    }
    const len = Number(res.headers.get('content-length'));
    if (!Number.isFinite(len) || len <= 0) throw new Error('The video link does not say how big the file is. Use a direct download link.');
    if (len > maxBytes) throw new Error('The video is ' + Math.round(len / 1048576) + ' MB. The limit here is ' + Math.round(maxBytes / 1048576) + ' MB.');
    return { body: res.body, length: len, type: type.startsWith('video/') ? type : 'video/mp4' };
  }
  throw new Error('The video link redirected too many times.');
}

async function openImageSource(fetchImpl, link, maxBytes) {
  let url = safeSourceUrl(normalizeSourceUrl(link));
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
    if (type && !/^image\/(jpeg|jpg|png)$/.test(type)) {
      throw new Error('The thumbnail link is not a JPG or PNG image.');
    }
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > maxBytes) {
      throw new Error('The thumbnail is larger than ' + Math.round(maxBytes / 1048576) + ' MB.');
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4) throw new Error('The thumbnail image is empty.');
    if (buf.length > maxBytes) throw new Error('The thumbnail is larger than ' + Math.round(maxBytes / 1048576) + ' MB.');
    return { body: buf, length: buf.length, type: type === 'image/png' ? 'image/png' : 'image/jpeg' };
  }
  throw new Error('The thumbnail link redirected too many times.');
}

const clip = (s, n) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);

/* Sends one video or Short. If this throws, `maybePosted` tells the caller whether YouTube may have kept it anyway. */
async function upload(env, fetchImpl, job) {
  const maxBytes = job.maxBytes || MAX_BYTES;
  const title = clip(job.title, 100);
  if (!title) throw new Error('The video has no title.');
  const isShort = job.format === 'short' || job.kind === 'short';
  let description = clip(job.description, 5000);
  if (isShort && !ytTools.hasShortsTag(title + ' ' + description)) {
    description = ytTools.ensureShortsTag(description, 5000);
  }
  const tags = (job.tags || []).map(t => clip(t, 30)).filter(Boolean);
  if (isShort && !tags.some(t => /^shorts?$/i.test(t))) tags.push('shorts');
  const src = await openSource(fetchImpl, job.fileUrl, maxBytes);

  const nowMs = (job.now ? new Date(job.now).getTime() : Date.now());
  const pubMs = job.publishAt ? new Date(job.publishAt).getTime() : NaN;
  const wantSchedule = (job.privacy === 'public') && Number.isFinite(pubMs) && pubMs > nowMs + 2 * 60000;
  const status = wantSchedule
    ? { privacyStatus: 'private', publishAt: new Date(pubMs).toISOString(), selfDeclaredMadeForKids: false }
    : { privacyStatus: job.privacy || 'private', selfDeclaredMadeForKids: false };

  const meta = {
    snippet: { title: title, description: description, tags: tags.slice(0, 15), categoryId: '28' },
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
  const actuallyScheduled = wantSchedule && !(b.status && !b.status.publishAt && b.status.privacyStatus && b.status.privacyStatus !== 'private');
  const outPrivacy = actuallyScheduled
    ? 'scheduled'
    : ((b.status && b.status.privacyStatus) || meta.status.privacyStatus);
  return {
    id: String(b.id),
    url: isShort ? ('https://youtube.com/shorts/' + b.id) : ('https://youtu.be/' + b.id),
    privacy: outPrivacy,
    scheduled: actuallyScheduled,
    publishAt: actuallyScheduled ? ((b.status && b.status.publishAt) || status.publishAt) : null
  };
}

/* Pulls live views, likes, comments, and status using the existing youtube.readonly scope. */
async function fetchVideoStats(fetchImpl, access, ids) {
  const clean = [...new Set((ids || []).map(x => String(x || '').trim()).filter(x => /^[a-zA-Z0-9_-]{3,20}$/.test(x)))];
  const out = {};
  for (let i = 0; i < clean.length; i += 50) {
    const batch = clean.slice(i, i + 50);
    const url = VIDEOS_URL + '?part=statistics,status,contentDetails&id=' + encodeURIComponent(batch.join(','));
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { authorization: 'Bearer ' + access },
        signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
      });
    } catch (e) { throw new Error('Could not reach YouTube to sync video stats.'); }
    if (!res.ok) throw new Error('YouTube stats returned status ' + res.status + '.');
    let b = {};
    try { b = await res.json(); } catch (e) { /* empty */ }
    (b.items || []).forEach(item => {
      if (!item || !item.id) return;
      const st = item.statistics || {};
      const status = item.status || {};
      const det = item.contentDetails || {};
      out[String(item.id)] = {
        views: Number(st.viewCount || 0),
        likes: Number(st.likeCount || 0),
        comments: Number(st.commentCount || 0),
        privacy: String(status.privacyStatus || ''),
        publishAt: status.publishAt || null,
        duration: String(det.duration || '')
      };
    });
  }
  return out;
}

/* Uploads a custom thumbnail (JPG/PNG) for an already-uploaded video using the youtube.upload scope.
   For YouTube Shorts, YouTube only reliably applies thumbnails after video processing finishes. */
async function uploadThumbnail(env, fetchImpl, job) {
  const videoId = String(job && job.videoId || '').trim();
  if (!/^[a-zA-Z0-9_-]{3,20}$/.test(videoId)) throw new Error('Invalid YouTube video ID for thumbnail.');
  const maxBytes = job.maxBytes || MAX_THUMB_BYTES;
  const img = await openImageSource(fetchImpl, job.thumbnailUrl, maxBytes);
  let res;
  try {
    res = await fetchImpl(THUMB_URL + '?videoId=' + encodeURIComponent(videoId), {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + job.accessToken,
        'content-type': img.type,
        'content-length': String(img.length)
      },
      body: img.body,
      signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
    });
  } catch (e) { throw new Error('Could not reach YouTube to upload the thumbnail.'); }
  if (!res.ok) {
    let why = ''; try { const b = await res.json(); why = b.error && (b.error.message || (b.error.errors && b.error.errors[0] && b.error.errors[0].reason)) || ''; } catch (e) { /* none */ }
    throw new Error('Thumbnail upload returned ' + res.status + (why ? ': ' + scrub(env, why) : '') + '.');
  }
  return { ok: true, videoId };
}

module.exports = { configured, uploadOn, privacyOf, redirectUri, consentUrl, exchangeCode, accessToken, channelName, normalizeSourceUrl, safeSourceUrl, upload, uploadThumbnail, fetchVideoStats, MAX_BYTES, MAX_THUMB_BYTES };
