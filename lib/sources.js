/* Fetches the public news the research agent is allowed to use: Google News India (RSS) and
   Hacker News (Algolia search). Each source is {title, url, publishedAt, snippet, site}.
   A failure in one feed does not stop the other. */
'use strict';

const decode = s => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const stripTags = s => decode(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

function tag(block, name) {
  const m = block.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? m[1] : '';
}

function parseRss(xml) {
  const items = String(xml || '').match(/<item>[\s\S]*?<\/item>/gi) || [];
  return items.map(block => {
    const src = block.match(/<source\s+url="([^"]+)"[^>]*>([\s\S]*?)<\/source>/i);
    let site = '';
    if (src) { try { site = new URL(decode(src[1])).hostname.replace(/^www\./, ''); } catch (e) { /* ignore */ } }
    const pub = new Date(stripTags(tag(block, 'pubDate')));
    return {
      title: stripTags(tag(block, 'title')),
      url: stripTags(tag(block, 'link')),
      publishedAt: isNaN(pub.getTime()) ? null : pub.toISOString(),
      snippet: stripTags(tag(block, 'description')).slice(0, 300),
      site
    };
  }).filter(x => x.title && /^https:\/\//.test(x.url));
}

function parseHn(json) {
  const hits = (json && json.hits) || [];
  return hits.map(h => ({
    title: String(h.title || '').trim(),
    url: h.url || (h.objectID ? 'https://news.ycombinator.com/item?id=' + h.objectID : ''),
    publishedAt: h.created_at || null,
    snippet: '',
    site: h.url ? '' : 'news.ycombinator.com'
  })).filter(x => x.title && /^https:\/\//.test(x.url));
}

async function getText(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { 'user-agent': 'reelworks/1.0' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
  if (!res.ok) throw new Error('status ' + res.status);
  return res.text();
}

async function getSources(niche, fetchImpl) {
  const f = fetchImpl || fetch;
  const q = encodeURIComponent(String(niche || '').slice(0, 120));
  const jobs = [
    getText(f, 'https://news.google.com/rss/search?q=' + q + '%20when%3A2d&hl=en-IN&gl=IN&ceid=IN%3Aen').then(parseRss),
    getText(f, 'https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=20&query=' + q).then(t => parseHn(JSON.parse(t)))
  ];
  const settled = await Promise.allSettled(jobs);
  const all = [];
  settled.forEach(r => { if (r.status === 'fulfilled') all.push(...r.value.slice(0, 20)); });
  const seen = new Set();
  return all.filter(x => { if (seen.has(x.url)) return false; seen.add(x.url); return true; }).slice(0, 40);
}

module.exports = { getSources, parseRss, parseHn };
