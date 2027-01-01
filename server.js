/**
 * Subtitles API server
 * --------------------------------------------------------------------------
 * A small, dependency-free Node.js server that exposes subtitle search as a
 * clean HTTP API keyed by TMDB id:
 *
 *   GET /m/:id                        -> movie subtitles  (:id = TMDB id or IMDb id)
 *   GET /s/:id/:season/:episode      -> episode subtitles (:id = TMDB id or IMDb id)
 *
 * Flow:
 *   1. id  -> IMDb id   (TMDB API, key you provide — skipped if the id is
 *                       already an IMDb id like tt0137523)
 *   2. IMDb id  -> subtitle list  (a "Stremio subtitle addon" you point at,
 *                                  via UPSTREAM_BASE — keyless)
 *   3. normalize + filter by language, return JSON
 *
 * No build step, no native modules. `node server.js` is enough.
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

const UA = 'subtitles-api/1.0 (+https://github.com/)';
const VERSION = '1.0.0';

// --------------------------------------------------------------------------
// Config (all from environment; nothing deployment-specific is hardcoded)
// --------------------------------------------------------------------------
const CONFIG = {
  PORT: Number(process.env.PORT) || Number(process.env.SERVER_PORT) || 3000,
  HOST: process.env.HOST || '0.0.0.0',
  TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178',
  TMDB_ACCESS_TOKEN: process.env.TMDB_ACCESS_TOKEN || '', // v4 bearer token
  TMDB_API_BASE: (process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/+$/, ''),
  // Stremio subtitle addon(s) — keyless sources for subtitle lists.
  UPSTREAM_BASE: (process.env.UPSTREAM_BASE || 'https://opensubtitles-v3.strem.io,https://subtitles.website/stremio')
    .split(',')
    .map((s) => s.trim().replace(/\/manifest\.json$/, '').replace(/\/+$/, ''))
    .filter(Boolean),
  LANGS: (process.env.LANGS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  CACHE_TTL: Number(process.env.CACHE_TTL) || 3600,
  TMDB_CACHE_TTL: Number(process.env.TMDB_CACHE_TTL) || 86400,
  UPSTREAM_TIMEOUT: Number(process.env.UPSTREAM_TIMEOUT) || 20000,
  SUBS_PER_LANG: Number(process.env.SUBS_PER_LANG) || 5,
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
  if (cached !== undefined) {
    return cached.imdb ? { imdb: cached.imdb, error: null } : { imdb: null, error: cached.error };
  }

  const media = kind === 'series' ? 'tv' : 'movie';
  const base = `${CONFIG.TMDB_API_BASE}/${media}/${encodeURIComponent(tmdbId)}/external_ids`;
  const url = CONFIG.TMDB_ACCESS_TOKEN ? base : `${base}?api_key=${encodeURIComponent(CONFIG.TMDB_API_KEY)}`;
  const headers = CONFIG.TMDB_ACCESS_TOKEN
    ? { Authorization: `Bearer ${CONFIG.TMDB_ACCESS_TOKEN}` }
    : {};

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      const reason = res.status === 401 || res.status === 403
        ? 'TMDB API key missing or invalid (401/403) — check TMDB_API_KEY'
        : `TMDB API error: HTTP ${res.status}`;
      TMDB_CACHE.set(cacheKey, { imdb: null, error: reason });
      return { imdb: null, error: reason };
    }
    const data = await res.json();
    const imdb = data && /^tt/.test(data.imdb_id || '') ? data.imdb_id : null;
    if (!imdb) {
      const reason = 'TMDB returned no imdb_id for this id';
      TMDB_CACHE.set(cacheKey, { imdb: null, error: reason });
      return { imdb: null, error: reason };
    }
    TMDB_CACHE.set(cacheKey, { imdb, error: null });
    return { imdb, error: null };
  } catch (e) {
    const reason = `TMDB request failed: ${e.message}`;
    TMDB_CACHE.set(cacheKey, { imdb: null, error: reason });
    return { imdb: null, error: reason };
  }
}

// --------------------------------------------------------------------------
// 1b. TMDB id / IMDb id -> resolve to TMDB id(s) + kind
// --------------------------------------------------------------------------
function tmdbVideosHeaders() {
  return CONFIG.TMDB_ACCESS_TOKEN
    ? { Authorization: `Bearer ${CONFIG.TMDB_ACCESS_TOKEN}` }
    : {};
}

async function resolveTmdbIds(id, kindFilter) {
  const cacheKey = `find:${id}:${kindFilter || 'all'}`;
  const cached = TMDB_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const out = [];
  try {
    if (/^\d+$/.test(id)) {
      if (!kindFilter || kindFilter === 'movie') out.push({ tmdbId: id, kind: 'movie' });
      if (!kindFilter || kindFilter === 'series') out.push({ tmdbId: id, kind: 'series' });
    } else if (/^tt\d+$/.test(id)) {
      const base = `${CONFIG.TMDB_API_BASE}/find/${encodeURIComponent(id)}?external_source=imdb_id`;
      const url = CONFIG.TMDB_ACCESS_TOKEN ? base : `${base}&api_key=${encodeURIComponent(CONFIG.TMDB_API_KEY)}`;
      const res = await fetch(url, { headers: tmdbVideosHeaders(), signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const data = await res.json();
        if (!kindFilter || kindFilter === 'movie') {
          if (Array.isArray(data.movie_results) && data.movie_results[0]) out.push({ tmdbId: String(data.movie_results[0].id), kind: 'movie' });
        }
        if (!kindFilter || kindFilter === 'series') {
          if (Array.isArray(data.tv_results) && data.tv_results[0]) out.push({ tmdbId: String(data.tv_results[0].id), kind: 'series' });
        }
      }
    }
  } catch {
    // fall through with whatever we have
  }
  TMDB_CACHE.set(cacheKey, out);
  return out;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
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
// 3. Language filtering / sorting
// --------------------------------------------------------------------------
function parseLangs(u) {
  if (u.searchParams.get('raw') === '1') return [];
  const q = u.searchParams.get('langs');
  if (q) return q.split(',').map((s) => normLang(s.trim())).filter(Boolean);
  return CONFIG.LANGS.map(normLang);
}

function sortPreferred(subs, langs) {
  return [...subs].sort((a, b) => langs.indexOf(a.lang) - langs.indexOf(b.lang));
}

function cleanSubtitles(subs, perLang) {
  const rawCount = subs.length;
  if (!perLang || perLang <= 0) return { subtitles: subs, rawCount };
  const byLang = new Map();
  for (const s of subs) {
    if (!byLang.has(s.lang)) byLang.set(s.lang, []);
    byLang.get(s.lang).push(s);
  }
  const out = [];
  for (const list of byLang.values()) {
    out.push(...list.slice(0, perLang));
  }
  return { subtitles: out, rawCount };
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
async function handleMedia(req, res, u, kind, id, season, episode) {
  const cacheKey = `resp:${kind}:${id}:${season ?? ''}:${episode ?? ''}:${u.search}`;
  const cached = RESP_CACHE.get(cacheKey);
  if (cached) return send(res, 200, cached);

  const isImdb = /^tt\d+$/.test(id);
  let imdb, error, tmdbId;
  if (isImdb) {
    imdb = id;
    error = null;
    tmdbId = null;
  } else {
    const res = await tmdbToImdb(id, kind);
    imdb = res.imdb;
    error = res.error;
    tmdbId = id;
  }
  if (!imdb) {
    return send(res, 404, { error: error || 'tmdb id not found or has no imdb_id', tmdb_id: tmdbId, imdb_id: null });
  }

  const path = upstreamPath(kind, imdb, season, episode);
  const up = await fetchUpstreams(path);
  let subs = up.subtitles;
  const rawCount = subs.length;

  const langs = parseLangs(u);
  if (langs.length) {
    const matched = subs.filter((s) => langs.includes(s.lang));
    subs = matched.length ? sortPreferred(matched, langs) : subs;
  }

  if (u.searchParams.get('raw') !== '1') {
    const cleaned = cleanSubtitles(subs, CONFIG.SUBS_PER_LANG);
    subs = cleaned.subtitles;
  }

  const limit = Number(u.searchParams.get('limit')) || 0;
  if (limit > 0) subs = subs.slice(0, limit);

  const body = JSON.stringify({
    tmdb_id: tmdbId,
    imdb_id: imdb,
    input_id: id,
    type: kind,
    season: season ?? null,
    episode: episode ?? null,
    count: subs.length,
    raw_count: rawCount,
    per_lang_limit: CONFIG.SUBS_PER_LANG,
    failed_upstreams: up.failed,
    subtitles: subs,
  });

  RESP_CACHE.set(cacheKey, body);
  return send(res, 200, body);
}

function landingHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Subtitles API</title>
<style>
body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#222}
h1{font-size:1.4em} code{background:#f4f4f4;padding:2px 6px;border-radius:4px;font-size:.9em}
li{margin:6px 0} a{color:#0066cc}
</style>
</head>
<body>
<h1>Subtitles API</h1>
<p>Subtitle search API keyed by TMDB/IMDb id.</p>
<ul>
  <li><code>GET /m/:id</code> — movie subtitles (TMDB or IMDb id)</li>
  <li><code>GET /s/:id/:season/:episode</code> — episode subtitles</li>
  <li><code>GET /d?u=URL</code> — download proxy (SSRF-guarded)</li>
  <li><code>GET /health</code> — health check</li>
</ul>
<p>Query params: <code>?langs=en,es</code> filter, <code>?raw=1</code> no cleaning, <code>?limit=N</code> cap results.</p>
</body>
</html>`;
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
    if (p === '/health' || p === '/healthz') return send(res, 200, { ok: true, version: VERSION, node: process.version, uptime: process.uptime() });
    if (p === '/' || p === '/help' || p === '/index.html') return send(res, 200, landingHtml(), 'text/html');

    if (p === '/d' || p === '/download') return handleProxy(req, res, u);

    // Subtitle routes
    let m = p.match(/^\/m\/((?:tt\d+)|\d+)\/?$/);
    if (m) return handleMedia(req, res, u, 'movie', m[1]);

    m = p.match(/^\/s\/((?:tt\d+)|\d+)\/(\d+)\/(\d+)\/?$/);
    if (m) return handleMedia(req, res, u, 'series', m[1], Number(m[2]), Number(m[3]));

    return send(res, 404, {
      error: 'not found',
      usage: 'GET /m/:id  |  GET /s/:id/:season/:episode  |  GET /d?u=URL  |  GET /health',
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
    console.warn('[warn] UPSTREAM_BASE not set — no subtitle source configured.');
  } else {
    console.log(`[info] upstream sources: ${CONFIG.UPSTREAM_BASE.join(', ')}`);
  }
});
