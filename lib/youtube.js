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
const CHANNEL_STATS_URL = 'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true';
const SCOPE = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
const MAX_BYTES = 256 * 1024 * 1024; // the 60 second function limit is the real ceiling
const MAX_THUMB_BYTES = 2 * 1024 * 1024; // YouTube custom thumbnail limit is 2 MB
const QUOTA_UNITS = { upload: 1600, thumbnail: 50, list: 1, dailyLimit: 10000 };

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

/* Converts common share links (Google Drive, Dropbox) into direct download links.
   Always leaves non-matching URLs untouched; caller still validates with safeSourceUrl(). */
function normalizeDirectUrl(link) {
  const raw = String(link || '').trim();
  let u;
  try { u = new URL(raw); } catch (e) { return raw; }
  if (u.protocol !== 'https:') return raw;
  const h = u.hostname.toLowerCase();
  if (h === 'drive.google.com' || h === 'docs.google.com') {
    const m = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
    const id = (m && m[1]) || u.searchParams.get('id');
    if (id && /^[a-zA-Z0-9_-]{10,}$/.test(id)) {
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

async function openSource(fetchImpl, link, maxBytes, opts) {
  const o = opts || {};
  const wantImage = !!o.image;
  let url = safeSourceUrl(wantImage ? link : normalizeDirectUrl(link));
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try { res = await fetchImpl(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined }); }
    catch (e) { throw new Error(wantImage ? 'Could not open the thumbnail link.' : 'Could not open the video link.'); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = safeSourceUrl(new URL(res.headers.get('location'), url).toString());
      continue;
    }
    if (!res.ok) throw new Error((wantImage ? 'The thumbnail link' : 'The video link') + ' answered with status ' + res.status + '.');
    const len = Number(res.headers.get('content-length'));
    if (!Number.isFinite(len) || len <= 0) throw new Error((wantImage ? 'The thumbnail link' : 'The video link') + ' does not say how big the file is. Use a direct download link.');
    if (len > maxBytes) throw new Error('The file is ' + Math.round(len / 1048576) + ' MB. The limit here is ' + Math.round(maxBytes / 1048576) + ' MB.');
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (wantImage) {
      if (!/^image\/(jpeg|jpg|png|webp)$/.test(type)) throw new Error('Thumbnail must be a JPEG, PNG, or WebP image link.');
      return { body: res.body, length: len, type: type === 'image/jpg' ? 'image/jpeg' : type };
    }
    if (type && !/^(video\/|application\/octet-stream|binary\/octet-stream)/.test(type)) {
      const hint = /drive\.google\.com|drive\.usercontent\.google\.com/.test(url.hostname)
        ? ' Make sure the Google Drive file is set to "Anyone with the link" and under 100 MB.'
        : ' Use a direct download link.';
      throw new Error('That link is a web page, not a video file.' + hint);
    }
    return { body: res.body, length: len, type: type.startsWith('video/') ? type : 'video/mp4' };
  }
  throw new Error('The link redirected too many times.');
}

const clip = (s, n) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);

function prepareMetadata(job) {
  const isShort = String(job.format || '').toLowerCase() === 'short';
  const title = clip(job.title, 100);
  let desc = clip(job.description, 4980);
  let tags = (job.tags || []).map(t => clip(t, 30)).filter(Boolean);
  if (isShort) {
    if (!/#shorts\b/i.test(title + ' ' + desc)) {
      desc = clip((desc ? desc + '\n\n' : '') + '#Shorts', 5000);
    }
    if (!tags.some(t => t.toLowerCase() === 'shorts')) {
      tags.push('Shorts');
    }
  }
  tags = [...new Set(tags)].slice(0, 15);
  const categoryId = /^\d{1,3}$/.test(String(job.categoryId || '')) ? String(job.categoryId) : '28';
  const snippet = { title, description: desc, tags, categoryId };
  if (job.defaultLanguage && /^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/.test(String(job.defaultLanguage))) {
    snippet.defaultLanguage = String(job.defaultLanguage);
    snippet.defaultAudioLanguage = String(job.defaultLanguage);
  }
  const status = { selfDeclaredMadeForKids: false };
  let scheduled = false;
  let publishAtIso = null;
  if (job.publishAt) {
    const dt = new Date(job.publishAt);
    const refMs = job.now ? new Date(job.now).getTime() : Date.now();
    if (!isNaN(dt.getTime()) && dt.getTime() > refMs + 60000) {
      // YouTube Data API v3 requires privacyStatus='private' when publishAt is set; YouTube flips it public at publishAt.
      status.privacyStatus = 'private';
      status.publishAt = dt.toISOString();
      publishAtIso = status.publishAt;
      scheduled = true;
    } else {
      status.privacyStatus = job.privacy || 'private';
    }
  } else {
    status.privacyStatus = job.privacy || 'private';
  }
  return { snippet, status, scheduled, publishAtIso };
}

/* Sends one video (or Short). If this throws, `maybePosted` tells the caller whether YouTube may have kept it anyway. */
async function upload(env, fetchImpl, job) {
  const maxBytes = job.maxBytes || MAX_BYTES;
  const title = clip(job.title, 100);
  if (!title) throw new Error('The video has no title.');
  const src = await openSource(fetchImpl, job.fileUrl, maxBytes);
  const { snippet, status, scheduled, publishAtIso } = prepareMetadata(job);
  const meta = { snippet, status };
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
  const isShort = String(job.format || '').toLowerCase() === 'short';
  return {
    id,
    url: isShort ? ('https://www.youtube.com/shorts/' + id) : ('https://youtu.be/' + id),
    shortsUrl: isShort ? ('https://www.youtube.com/shorts/' + id) : '',
    privacy: (b.status && b.status.privacyStatus) || meta.status.privacyStatus,
    publishAt: (b.status && b.status.publishAt) || publishAtIso || null,
    scheduled: !!(scheduled && ((b.status && b.status.publishAt) || publishAtIso))
  };
}

async function uploadThumbnail(env, fetchImpl, job) {
  const src = await openSource(fetchImpl, job.imageUrl, MAX_THUMB_BYTES, { image: true });
  let res;
  try {
    res = await fetchImpl(THUMB_URL + '?videoId=' + encodeURIComponent(String(job.videoId)) + '&uploadType=media', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + job.accessToken,
        'content-type': src.type,
        'content-length': String(src.length)
      },
      body: src.body,
      duplex: 'half',
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
  } catch (e) { throw new Error('Could not upload the custom thumbnail.'); }
  if (!res.ok) {
    let why = ''; try { const b = await res.json(); why = (b.error && b.error.message) || ''; } catch (e) { /* ignore */ }
    throw new Error('YouTube declined the thumbnail (' + res.status + (why ? ': ' + scrub(env, why) : '') + ').');
  }
  return { ok: true };
}

function parseIsoDuration(iso) {
  const m = String(iso || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}

/* Fetches live statistics + privacy status for up to N video IDs using youtube.readonly (1 unit per 50 videos). */
async function fetchStats(env, fetchImpl, job) {
  const ids = [...new Set((job.videoIds || []).map(x => String(x || '').trim()).filter(x => /^[a-zA-Z0-9_-]{6,20}$/.test(x)))];
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const url = VIDEOS_URL + '?part=statistics,status,contentDetails,snippet&id=' + encodeURIComponent(chunk.join(','));
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { authorization: 'Bearer ' + job.accessToken },
        signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
      });
    } catch (e) { throw new Error('Could not reach YouTube to sync video stats.'); }
    if (!res.ok) {
      let why = ''; try { const b = await res.json(); why = (b.error && b.error.message) || ''; } catch (e) { /* ignore */ }
      throw new Error('YouTube stats sync failed (' + res.status + (why ? ': ' + scrub(env, why) : '') + ').');
    }
    const body = await res.json();
    (body.items || []).forEach(it => {
      const st = it.statistics || {};
      const status = it.status || {};
      const cd = it.contentDetails || {};
      const dur = parseIsoDuration(cd.duration);
      out[it.id] = {
        id: it.id,
        views: Number(st.viewCount) || 0,
        likes: Number(st.likeCount) || 0,
        comments: Number(st.commentCount) || 0,
        privacy: String(status.privacyStatus || ''),
        publishAt: status.publishAt || null,
        durationSec: dur,
        title: String((it.snippet && it.snippet.title) || '').slice(0, 100),
        isShort: dur !== null && dur > 0 && dur <= 180
      };
    });
  }
  return out;
}

async function fetchChannelStats(fetchImpl, access) {
  try {
    const res = await fetchImpl(CHANNEL_STATS_URL, {
      headers: { authorization: 'Bearer ' + access },
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
    });
    if (!res.ok) return null;
    const b = await res.json();
    const item = b.items && b.items[0];
    if (!item) return null;
    const st = item.statistics || {};
    return {
      title: String((item.snippet && item.snippet.title) || '').slice(0, 80),
      subscribers: Number(st.subscriberCount) || 0,
      totalViews: Number(st.viewCount) || 0,
      videoCount: Number(st.videoCount) || 0
    };
  } catch (e) { return null; }
}

module.exports = {
  configured, uploadOn, privacyOf, redirectUri, consentUrl, exchangeCode, accessToken,
  channelName, normalizeDirectUrl, safeSourceUrl, prepareMetadata, upload, uploadThumbnail,
  parseIsoDuration, fetchStats, fetchChannelStats, MAX_BYTES, MAX_THUMB_BYTES, QUOTA_UNITS
};
