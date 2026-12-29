/**
 * Subtitles API server
 * --------------------------------------------------------------------------
 * A small, dependency-free Node.js server that exposes subtitle search as a
 * clean HTTP API keyed by TMDB id:
 *
 *   GET /m/:tmdbId                       -> movie subtitles
 *   GET /s/:tmdbId/:season/:episode      -> episode subtitles
 *
 * Flow:
 *   1. TMDB id  -> IMDb id   (TMDB API, key you provide)
 *   2. IMDb id  -> subtitle list  (a "Stremio subtitle addon" you point at,
 *                                  via UPSTREAM_BASE — keyless)
 *   3. normalize + filter by language, return JSON
 *
 * Optional: OpenSubtitles official API as a second source (set
 * OPENSUBTITLES_API_KEY). Served through a lazy /os/:fileId.srt proxy so the
 * daily download quota is only spent when a subtitle is actually fetched.
 *
 * No build step, no native modules. `node server.js` is enough.
 */

import http from 'node:http';
import { URL } from 'node:url';

const UA = 'subtitles-api/1.0 (+https://github.com/)';

// --------------------------------------------------------------------------
// Config (all from environment; nothing deployment-specific is hardcoded)
// --------------------------------------------------------------------------
const CONFIG = {
  PORT: Number(process.env.PORT) || Number(process.env.SERVER_PORT) || 3000,
  HOST: process.env.HOST || '0.0.0.0',
  TMDB_API_KEY: process.env.TMDB_API_KEY || '',
  TMDB_ACCESS_TOKEN: process.env.TMDB_ACCESS_TOKEN || '', // v4 bearer token
  TMDB_API_BASE: (process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/+$/, ''),
  UPSTREAM_BASE: (process.env.UPSTREAM_BASE || '')
    .split(',')
    .map((s) => s.trim().replace(/\/manifest\.json$/, '').replace(/\/+$/, ''))
    .filter(Boolean),
  OPENSUBTITLES_API_KEY: process.env.OPENSUBTITLES_API_KEY || '',
  LANGS: (process.env.LANGS || 'en')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  CACHE_TTL: Number(process.env.CACHE_TTL) || 3600, // seconds, final responses
  TMDB_CACHE_TTL: Number(process.env.TMDB_CACHE_TTL) || 86400, // seconds
  UPSTREAM_TIMEOUT: Number(process.env.UPSTREAM_TIMEOUT) || 20000,
  PUBLIC_URL: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
};

// language aliases so 'english' / 'eng' / 'en' all match the user's 'en'
const LANG_ALIASES = {
  english: 'en',
  eng: 'en',
  spanish: 'es',
  spa: 'es',
  french: 'fr',
  fre: 'fr',
  german: 'de',
  ger: 'de',
  deutsch: 'de',
  italian: 'it',
  ita: 'it',
  portuguese: 'pt',
  por: 'pt',
  russian: 'ru',
  rus: 'ru',
  arabic: 'ar',
  ara: 'ar',
  japanese: 'ja',
  jpn: 'ja',
  korean: 'ko',
  kor: 'ko',
  chinese: 'zh',
  chi: 'zh',
  zho: 'zh',
  hindi: 'hi',
  hin: 'hi',
  turkish: 'tr',
  tur: 'tr',
  polish: 'pl',
  pol: 'pl',
  dutch: 'nl',
  nld: 'nl',
  ukrainian: 'uk',
  ukr: 'uk',
  thai: 'th',
  tha: 'th',
  vietnamese: 'vi',
  vie: 'vi',
  indonesian: 'id',
  ind: 'id',
  bahasa: 'id',
  greek: 'el',
  ell: 'el',
  gre: 'el',
  hebrew: 'he',
  heb: 'he',
  persian: 'fa',
  fas: 'fa',
  romanian: 'ro',
  rum: 'ro',
  czech: 'cs',
  ces: 'cs',
  hungarian: 'hu',
  hun: 'hu',
  danish: 'da',
  dan: 'da',
  finnish: 'fi',
  fin: 'fi',
  swedish: 'sv',
  swe: 'sv',
  norwegian: 'no',
  nor: 'no',
  bulgarian: 'bg',
  bul: 'bg',
  croatian: 'hr',
  hrv: 'hr',
  serbian: 'sr',
  srp: 'sr',
  slovenian: 'sl',
  slv: 'sl',
  slovak: 'sk',
  slk: 'sk',
  bengali: 'bn',
  ben: 'bn',
  tamil: 'ta',
  tam: 'ta',
  telugu: 'te',
  tel: 'te',
  malayalam: 'ml',
  mal: 'ml',
};
function normLang(raw) {
  const l = String(raw || 'unknown').toLowerCase().trim();
  return LANG_ALIASES[l] || l;
}

// --------------------------------------------------------------------------
// Tiny TTL cache (Map with insertion-order eviction of oldest)
// --------------------------------------------------------------------------
function makeCache(ttlMs, max = 2000) {
  const m = new Map();
  return {
    get(k) {
      const v = m.get(k);
      if (!v) return undefined;
      if (Date.now() - v.t > ttlMs) {
        m.delete(k);
        return undefined;
      }
      return v.v;
    },
    set(k, v) {
      if (m.size >= max) {
        const oldest = m.keys().next().value;
        if (oldest !== undefined) m.delete(oldest);
      }
      m.set(k, { t: Date.now(), v });
    },
  };
}
const TMDB_CACHE = makeCache(CONFIG.TMDB_CACHE_TTL * 1000);
const RESP_CACHE = makeCache(CONFIG.CACHE_TTL * 1000);
const OSLINK_CACHE = makeCache(24 * 60 * 60 * 1000); // OpenSubtitles links live ~24h

// --------------------------------------------------------------------------
// HTTP helpers
// --------------------------------------------------------------------------
function send(res, status, body, type = 'application/json') {
  const txt = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': status >= 400 ? 'no-store' : 'public, max-age=300',
  });
  res.end(txt);
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function shortName(base) {
  try {
    return new URL(base).hostname.replace(/^www\./, '').split('.')[0] || base;
  } catch {
    return base;
  }
}

// --------------------------------------------------------------------------
// 1. TMDB id -> IMDb id
// --------------------------------------------------------------------------
async function tmdbToImdb(tmdbId, kind) {
  const cacheKey = `tmdb:${kind}:${tmdbId}`;
  const cached = TMDB_CACHE.get(cacheKey);
  if (cached !== undefined) return cached; // may be null

  const media = kind === 'series' ? 'tv' : 'movie';
  const base = `${CONFIG.TMDB_API_BASE}/${media}/${encodeURIComponent(tmdbId)}`;
  const url = CONFIG.TMDB_ACCESS_TOKEN ? base : `${base}?api_key=${encodeURIComponent(CONFIG.TMDB_API_KEY)}`;
  const headers = CONFIG.TMDB_ACCESS_TOKEN
    ? { Authorization: `Bearer ${CONFIG.TMDB_ACCESS_TOKEN}` }
    : {};

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      TMDB_CACHE.set(cacheKey, null);
      return null;
    }
    const data = await res.json();
    const imdb = data && /^tt/.test(data.imdb_id || '') ? data.imdb_id : null;
    TMDB_CACHE.set(cacheKey, imdb);
    return imdb;
  } catch {
    TMDB_CACHE.set(cacheKey, null);
    return null;
  }
}

// --------------------------------------------------------------------------
// 2. Upstream Stremio subtitle addon(s) -> subtitle list
// --------------------------------------------------------------------------
function upstreamPath(kind, imdbId, season, episode) {
  if (kind === 'movie') return `/subtitles/movie/${imdbId}.json`;
  return `/subtitles/series/${imdbId}:${season}:${episode}.json`;
}

function normalizeSub(s, source) {
  if (!s || !s.url) return null;
  const release = s.releaseName || s.movieReleaseName || s.release || '';
  const fileName = s.fileName || s.subtitleFileName || s.file_name || '';
  const id = s.id != null ? s.id : fileName || Math.random().toString(36).slice(2);
  return {
    id: `${source}:${id}`,
    url: s.url,
    lang: normLang(s.lang),
    release,
    fileName,
    source,
  };
}

async function fetchUpstreams(path) {
  const results = await Promise.all(
    CONFIG.UPSTREAM_BASE.map(async (base) => {
      try {
        const data = await fetchJson(`${base}${path}`, CONFIG.UPSTREAM_TIMEOUT);
        const subs = Array.isArray(data.subtitles) ? data.subtitles : [];
        return { base, subs, err: null };
      } catch (e) {
        return { base, subs: [], err: e.message };
      }
    }),
  );

  const out = [];
  const seen = new Set();
  const failed = [];
  for (const r of results) {
    if (r.err) {
      failed.push({ base: r.base, error: r.err });
      continue;
    }
    const source = shortName(r.base);
    for (const s of r.subs) {
      const norm = normalizeSub(s, source);
      if (!norm) continue;
      if (seen.has(norm.url)) continue;
      seen.add(norm.url);
      out.push(norm);
    }
  }
  return { subtitles: out, failed };
}

// --------------------------------------------------------------------------
// 2b. Optional OpenSubtitles source (keyed) -> lazy /os/:fileId.srt proxy
// --------------------------------------------------------------------------
function osProxyUrl(fileId) {
  const base = CONFIG.PUBLIC_URL || '';
  return `${base}/os/${fileId}.srt`;
}

async function fetchOpenSubtitles(imdbId, kind, season, episode) {
  if (!CONFIG.OPENSUBTITLES_API_KEY) return [];
  const params = new URLSearchParams({
    imdb_id: imdbId,
    languages: CONFIG.LANGS.join(',') || 'en',
  });
  if (kind === 'movie') {
    params.set('type', 'movie');
  } else {
    params.set('type', 'episode');
    params.set('season_number', String(season));
    params.set('episode_number', String(episode));
  }
  const url = `https://api.opensubtitles.com/api/v1/subtitles?${params.toString()}`;
  try {
    const res = await fetch(url, {
      headers: { 'Api-Key': CONFIG.OPENSUBTITLES_API_KEY, 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const out = [];
    for (const item of data.data || []) {
      const attrs = item.attributes || {};
      const files = attrs.files || [];
      const file = files[0];
      if (!file || !file.file_id) continue;
      out.push({
        id: `opensubtitles:${file.file_id}`,
        url: osProxyUrl(file.file_id),
        lang: normLang(attrs.language),
        release: attrs.release || '',
        fileName: file.file_name || '',
        source: 'opensubtitles',
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function handleOs(req, res, fileId) {
  if (!CONFIG.OPENSUBTITLES_API_KEY) return send(res, 404, { error: 'OpenSubtitles not configured' });

  let link = OSLINK_CACHE.get(fileId);
  if (!link) {
    try {
      const r = await fetch('https://api.opensubtitles.com/api/v1/download', {
        method: 'POST',
        headers: { 'Api-Key': CONFIG.OPENSUBTITLES_API_KEY, 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ file_id: Number(fileId) }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return send(res, 502, { error: `opensubtitles download HTTP ${r.status}` });
      const d = await r.json();
      link = d.link;
      if (!link) return send(res, 502, { error: 'opensubtitles returned no link' });
      OSLINK_CACHE.set(fileId, link);
    } catch (e) {
      return send(res, 502, { error: `opensubtitles download failed: ${e.message}` });
    }
  }

  try {
    const sub = await fetch(link, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': UA } });
    if (!sub.ok) return send(res, 502, { error: `subtitle upstream HTTP ${sub.status}` });
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=86400',
    });
    for await (const chunk of sub.body) res.write(chunk);
    res.end();
  } catch (e) {
    return send(res, 502, { error: `subtitle stream failed: ${e.message}` });
  }
}

// --------------------------------------------------------------------------
// 3. Language filtering / sorting
// --------------------------------------------------------------------------
function parseLangs(u) {
  if (u.searchParams.get('all') === '1') return [];
  const q = u.searchParams.get('langs');
  if (q) return q.split(',').map((s) => normLang(s.trim())).filter(Boolean);
  return CONFIG.LANGS.map(normLang);
}

function sortPreferred(subs, langs) {
  return [...subs].sort((a, b) => langs.indexOf(a.lang) - langs.indexOf(b.lang));
}

// --------------------------------------------------------------------------
// Generic download proxy (?u=) for any subtitle URL (SSRF-guarded)
// --------------------------------------------------------------------------
function isPrivateHost(host) {
  if (!host) return true;
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
  }
  return false;
}

async function handleProxy(req, res, u) {
  const target = u.searchParams.get('u');
  if (!target) return send(res, 400, { error: 'missing ?u=' });
  let t;
  try {
    t = new URL(target);
  } catch {
    return send(res, 400, { error: 'invalid ?u=' });
  }
  if (t.protocol !== 'https:' && t.protocol !== 'http:') return send(res, 400, { error: 'only http(s) allowed' });
  if (isPrivateHost(t.hostname)) return send(res, 403, { error: 'blocked host' });
  try {
    const sub = await fetch(t, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': UA } });
    if (!sub.ok) return send(res, 502, { error: `upstream HTTP ${sub.status}` });
    res.writeHead(200, {
      'Content-Type': sub.headers.get('content-type') || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    });
    for await (const chunk of sub.body) res.write(chunk);
    res.end();
  } catch (e) {
    return send(res, 502, { error: `proxy failed: ${e.message}` });
  }
}

// --------------------------------------------------------------------------
// Main request handler
// --------------------------------------------------------------------------
async function handleMedia(req, res, u, kind, tmdbId, season, episode) {
  const cacheKey = `resp:${kind}:${tmdbId}:${season ?? ''}:${episode ?? ''}:${u.search}`;
  const cached = RESP_CACHE.get(cacheKey);
  if (cached) return send(res, 200, cached);

  const imdb = await tmdbToImdb(tmdbId, kind);
  if (!imdb) {
    return send(res, 404, { error: 'tmdb id not found or has no imdb_id', tmdb_id: tmdbId });
  }

  const path = upstreamPath(kind, imdb, season, episode);
  const [up, os] = await Promise.all([
    fetchUpstreams(path),
    fetchOpenSubtitles(imdb, kind, season, episode),
  ]);

  // merge OpenSubtitles first (often the exact match), dedupe on URL
  const seen = new Set();
  let subs = [...os, ...up.subtitles].filter((s) => (seen.has(s.url) ? false : (seen.add(s.url), true)));

  const langs = parseLangs(u);
  if (langs.length) {
    const matched = subs.filter((s) => langs.includes(s.lang));
    subs = matched.length ? sortPreferred(matched, langs) : subs; // fallback: return all if none match
  }

  const limit = Number(u.searchParams.get('limit')) || 0;
  if (limit > 0) subs = subs.slice(0, limit);

  const body = JSON.stringify({
    tmdb_id: tmdbId,
    imdb_id: imdb,
    type: kind,
    season: season ?? null,
    episode: episode ?? null,
    count: subs.length,
    failed_upstreams: up.failed,
    subtitles: subs,
  });

  RESP_CACHE.set(cacheKey, body);

  if (u.searchParams.get('redirect') === '1' && subs.length) {
    res.writeHead(302, { Location: subs[0].url, 'Access-Control-Allow-Origin': '*' });
    return res.end();
  }
  return send(res, 200, body);
}

function landingHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Subtitles API</title>
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px}
code{background:#f1f1f4;padding:2px 6px;border-radius:4px}pre{background:#0d1117;color:#e6edf3;padding:14px;border-radius:8px;overflow:auto}
h1{margin-bottom:4px}h2{margin-top:28px}a{color:#3b82f6}</style></head><body>
<h1>Subtitles API</h1>
<p>Search subtitles by TMDB id. Results are normalized to
<code>{ id, url, lang, release, fileName, source }</code>.</p>
<h2>Endpoints</h2>
<pre>GET /m/:tmdbId                         movie subtitles
GET /s/:tmdbId/:season/:episode        episode subtitles</pre>
<h2>Query params</h2>
<pre>?langs=en,es     filter/sort by languages (default from LANGS)
?all=1          ignore language filter, return everything
?limit=20       cap the number of results
?redirect=1    302 redirect to the best subtitle URL instead of JSON</pre>
<h2>Helpers</h2>
<pre>GET /os/:fileId.srt   OpenSubtitles lazy download proxy (if key set)
GET /d?u=URL           generic SSRF-guarded subtitle proxy
GET /health            { "ok": true }</pre>
<h2>Example</h2>
<pre>curl "https://your-host/m/550?langs=en"</pre>
<p>Configure via environment: <code>TMDB_API_KEY</code>, <code>UPSTREAM_BASE</code>,
<code>OPENSUBTITLES_API_KEY</code> (optional), <code>LANGS</code>, <code>PORT</code>.</p>
</body></html>`;
}

const server = http.createServer(async (req, res) => {
  let u;
  try {
    u = new URL(req.url || '/', 'http://localhost');
  } catch {
    return send(res, 400, { error: 'bad url' });
  }
  const p = u.pathname;

  try {
    if (p === '/health' || p === '/healthz') return send(res, 200, { ok: true });
    if (p === '/' || p === '/help' || p === '/index.html') return send(res, 200, landingHtml(), 'text/html');

    const os = p.match(/^\/os\/(\d+)\.srt$/);
    if (os) return handleOs(req, res, os[1]);

    if (p === '/d' || p === '/download') return handleProxy(req, res, u);

    let m = p.match(/^\/m\/(\d+)\/?$/);
    if (m) return handleMedia(req, res, u, 'movie', m[1]);

    m = p.match(/^\/s\/(\d+)\/(\d+)\/(\d+)\/?$/);
    if (m) return handleMedia(req, res, u, 'series', m[1], Number(m[2]), Number(m[3]));

    return send(res, 404, {
      error: 'not found',
      usage: 'GET /m/:tmdbId  |  GET /s/:tmdbId/:season/:episode',
    });
  } catch (e) {
    console.error('request failed', e);
    return send(res, 500, { error: 'internal error' });
  }
});

server.listen(CONFIG.PORT, CONFIG.HOST, () => {
  console.log(`subtitles-api listening on ${CONFIG.HOST}:${CONFIG.PORT}`);
  if (!CONFIG.TMDB_API_KEY && !CONFIG.TMDB_ACCESS_TOKEN) {
    console.warn('[warn] TMDB_API_KEY / TMDB_ACCESS_TOKEN not set — id mapping will fail.');
  }
  if (CONFIG.UPSTREAM_BASE.length === 0) {
    console.warn('[warn] UPSTREAM_BASE not set — no subtitle source configured. Set it to a Stremio subtitle addon base (no /manifest.json).');
  } else {
    console.log(`[info] upstream sources: ${CONFIG.UPSTREAM_BASE.join(', ')}`);
  }
  if (CONFIG.OPENSUBTITLES_API_KEY) console.log('[info] OpenSubtitles source enabled.');
});
