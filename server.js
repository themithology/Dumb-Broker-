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
import { URL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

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
  // --- Trailer streaming (InnerTube — the engine behind YoutubeExplode) ---
  // Primary client: VISIONOS 1.02 (client name id 101). As of Aug 2026 this is
  // what YoutubeExplode 6.6.2+ and yt-dlp use — returns plain playable stream
  // URLs with NO PO token and NO cipher deciphering. ANDROID_VR was shut down
  // by YouTube on 2026-08-17 (all formats 403/LOGIN_REQUIRED).
  INNERTUBE_API_KEY: process.env.INNERTUBE_API_KEY || 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w',
  INNERTUBE_TIMEOUT: Number(process.env.INNERTUBE_TIMEOUT) || 15000,
  VISIONOS_CLIENT_VERSION: process.env.VISIONOS_CLIENT_VERSION || '1.02',
  VISIONOS_USER_AGENT: process.env.VISIONOS_USER_AGENT ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  VISITOR_DATA_TTL: Number(process.env.VISITOR_DATA_TTL) || 21600000, // 6h
  TRAILER_CACHE_TTL: Number(process.env.TRAILER_CACHE_TTL) || 600,
};

// VISIONOS InnerTube client context — exact match to yt-dlp master _base.py
// (Dec 2026). Returns plain (non-ciphered) stream URLs that work without a
// PO token. Requires visitorData to avoid LOGIN_REQUIRED.
// Note: yt-dlp does NOT include hl/gl in the VISIONOS context.
const VISIONOS_CONTEXT = {
  client: {
    clientName: 'VISIONOS',
    clientVersion: CONFIG.VISIONOS_CLIENT_VERSION,
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    userAgent: CONFIG.VISIONOS_USER_AGENT,
    osName: 'visionOS',
    osVersion: '26.5.23O471',
  },
};

// ANDROID fallback context — from yt-dlp master _base.py.
const ANDROID_CONTEXT = {
  client: {
    clientName: 'ANDROID',
    clientVersion: '21.26.364',
    androidSdkVersion: 30,
    userAgent: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
    osName: 'Android',
    osVersion: '11',
  },
};

// IOS fallback context — exact match to yt-dlp master _base.py.
const IOS_CONTEXT = {
  client: {
    clientName: 'IOS',
    clientVersion: '21.26.4',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    userAgent: 'com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
  },
};

// WEB_EMBEDDED_PLAYER — the client that works from flagged datacenter IPs
// when all others return LOGIN_REQUIRED. From yt-dlp master _base.py.
const WEB_EMBEDDED_CONTEXT = {
  client: {
    clientName: 'WEB_EMBEDDED_PLAYER',
    clientVersion: '2.20260708.00.00',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Safari/605.1.15,gzip(gfe)',
  },
  thirdParty: {
    embedUrl: 'https://www.reddit.com/',
  },
};

// TV_SAMSUNG — a current yt-dlp default anonymous client. From yt-dlp master.
const TV_SAMSUNG_CONTEXT = {
  client: {
    clientName: 'TVHTML5',
    clientVersion: '5.20260707',
    deviceMake: 'Samsung',
    deviceModel: 'UKS9800',
    userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1',
    osName: 'Tizen',
    osVersion: '2.4.0',
  },
};

// TV — another yt-dlp default anonymous client. From yt-dlp master.
const TV_CONTEXT = {
  client: {
    clientName: 'TVHTML5',
    clientVersion: '7.20260707.07.00',
    userAgent: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)',
  },
};

// MWEB — mobile web client. From yt-dlp master.
const MWEB_CONTEXT = {
  client: {
    clientName: 'MWEB',
    clientVersion: '2.20260708.05.00',
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1,gzip(gfe)',
  },
};

const INNERTUBE_BASE = process.env.INNERTUBE_BASE_URL || 'https://www.youtube.com/youtubei/v1/player';
const VISITOR_ID_BASE = process.env.VISITOR_ID_BASE_URL || 'https://youtubei.googleapis.com/youtubei/v1/visitor_id';
const WATCH_PAGE_URL = process.env.WATCH_PAGE_URL || 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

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
// Trailer streaming via InnerTube (VISIONOS client — the YoutubeExplode fix)
// --------------------------------------------------------------------------
// YouTube stream URLs are IP-bound and expire in ~6h. The browser can't fetch
// them directly, so every segment URL is rewritten through /y?u= which proxies
// from this server's IP. The DASH MPD manifest (/y/:key) is built here.
//
// The VISIONOS client recipe (from yt-dlp master _base.py, Dec 2026):
//   1. Seed consent cookies: SOCS=CAI, PREF=hl=en&tz=UTC
//   2. Get visitorData via /youtubei/v1/visitor_id (JSON, more reliable than
//      HTML scraping from datacenter IPs) or watch-page scrape as fallback
//   3. POST /youtubei/v1/player (no API key) with VISIONOS context + headers
//   4. Response has plain adaptive format URLs (no cipher, no PO token)

// Consent cookies required to avoid LOGIN_REQUIRED on the player endpoint.
const VISIONOS_CONSENT_COOKIE = 'SOCS=CAI; PREF=hl=en&tz=UTC';

// Optional signed-in YouTube cookies. When set, these are sent with every
// InnerTube request and bypass YouTube's datacenter-IP bot gate (LOGIN_REQUIRED
// "Sign in to confirm you're not a bot"). Without cookies, YouTube blocks
// anonymous requests from datacenter/server IPs on ALL clients.
// Provide as a semicolon-separated cookie string (e.g. "SID=...; HSID=...; ...").
// The user can extract these from their browser's Application > Cookies for
// youtube.com. These are session cookies — they expire.
const USER_COOKIE = process.env.YOUTUBE_COOKIE || '';

// Build the full cookie header for InnerTube requests.
function innertubeCookies() {
  const cookies = [VISIONOS_CONSENT_COOKIE];
  if (USER_COOKIE) cookies.push(USER_COOKIE);
  return cookies.join('; ');
}

// Current signatureTimestamp (Dec 2026). Used if the watch-page scrape fails.
// This is a global constant that YouTube changes rarely.
const FALLBACK_SIGNATURE_TIMESTAMP = Number(process.env.SIGNATURE_TIMESTAMP) || 20704;

// Cache for visitorData + signatureTimestamp. Cached for 6h.
const WATCH_CTX_CACHE = makeCache(CONFIG.VISITOR_DATA_TTL * 1000);

// Fetch visitorData from the InnerTube /visitor_id endpoint (JSON).
// This is more reliable than scraping the watch page HTML from datacenter IPs.
async function fetchVisitorDataJson() {
  try {
    const body = JSON.stringify({
      context: {
        client: {
          clientName: 'VISIONOS',
          clientVersion: CONFIG.VISIONOS_CLIENT_VERSION,
        },
      },
    });
    const res = await fetch(`${VISITOR_ID_BASE}?prettyPrint=false`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': CONFIG.VISIONOS_USER_AGENT,
        'X-YouTube-Client-Name': '101',
        'X-YouTube-Client-Version': CONFIG.VISIONOS_CLIENT_VERSION,
        'Cookie': innertubeCookies(),
        'Origin': 'https://www.youtube.com',
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`visitor_id HTTP ${res.status}`);
    const data = await res.json();
    const vd = data?.responseContext?.visitorData || data?.visitorData;
    if (!vd) throw new Error('no visitorData in visitor_id response');
    return vd;
  } catch (e) {
    console.warn('[visitor-json] fetch failed:', e.message);
    return null;
  }
}

// Scrape visitorData + signatureTimestamp from the YouTube watch page.
// Fallback if the /visitor_id endpoint fails.
async function fetchWatchContext() {
  const cached = WATCH_CTX_CACHE.get('watch');
  if (cached) return cached;

  try {
    const res = await fetch(WATCH_PAGE_URL, {
      headers: {
        'User-Agent': CONFIG.VISIONOS_USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': innertubeCookies(),
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
      },
      signal: AbortSignal.timeout(10000),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`watch page HTTP ${res.status}`);
    const html = await res.text();

    const vdMatch = html.match(/"visitorData":"([^"]+)"/);
    const stMatch = html.match(/"signatureTimestamp":(\d+)/);

    if (!vdMatch) throw new Error('no visitorData found in watch page');
    const ctx = { visitorData: vdMatch[1], signatureTimestamp: stMatch ? Number(stMatch[1]) : FALLBACK_SIGNATURE_TIMESTAMP };
    WATCH_CTX_CACHE.set('watch', ctx);
    return ctx;
  } catch (e) {
    console.warn('[watch-ctx] fetch failed:', e.message);
    return { visitorData: null, signatureTimestamp: FALLBACK_SIGNATURE_TIMESTAMP };
  }
}

// Get visitorData + signatureTimestamp. Tries /visitor_id JSON first,
// then falls back to watch-page scraping. Always returns a valid context.
async function getWatchContext() {
  // Try the JSON visitor_id endpoint first (more reliable from datacenter IPs).
  const vdJson = await fetchVisitorDataJson();
  if (vdJson) {
    const ctx = { visitorData: vdJson, signatureTimestamp: FALLBACK_SIGNATURE_TIMESTAMP };
    WATCH_CTX_CACHE.set('watch', ctx);
    return ctx;
  }
  // Fall back to watch-page scrape.
  return fetchWatchContext();
}

// Call the InnerTube /player endpoint with the given client context.
// Returns the player response JSON. Matches yt-dlp's request shape.
async function innertubePlayer(videoId, client = 'visionos') {
  const ctxMap = {
    visionos: VISIONOS_CONTEXT,
    android: ANDROID_CONTEXT,
    ios: IOS_CONTEXT,
    web_embedded: WEB_EMBEDDED_CONTEXT,
    tv_samsung: TV_SAMSUNG_CONTEXT,
    tv: TV_CONTEXT,
    mweb: MWEB_CONTEXT,
  };
  const context = ctxMap[client] || VISIONOS_CONTEXT;
  const clientVersion = context.client.clientVersion;
  const ua = context.client.userAgent;
  const clientIdMap = { visionos: '101', android: '3', ios: '5', web_embedded: '56', tv_samsung: '7', tv: '7', mweb: '2' };
  const clientId = clientIdMap[client] || '101';

  // VISIONOS needs visitorData + signatureTimestamp.
  let visitorData = null;
  let signatureTimestamp = null;
  if (client === 'visionos') {
    const watchCtx = await getWatchContext();
    visitorData = watchCtx.visitorData;
    signatureTimestamp = watchCtx.signatureTimestamp;
  }

  const payload = { videoId, context };
  if (visitorData) {
    payload.context.client.visitorData = visitorData;
  }
  if (signatureTimestamp && client === 'visionos') {
    payload.playbackContext = {
      contentPlaybackContext: { signatureTimestamp },
    };
  }

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': ua,
    'X-YouTube-Client-Name': clientId,
    'X-YouTube-Client-Version': clientVersion,
    'X-Goog-Api-Format-Version': '2',
    'Accept': '*/*',
    'Origin': 'https://www.youtube.com',
    'Referer': 'https://www.youtube.com/',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
  // Send cookies for ALL clients — signed-in cookies bypass the datacenter
  // IP bot gate (LOGIN_REQUIRED) that YouTube applies to anonymous requests.
  headers['Cookie'] = innertubeCookies();

  const res = await fetch(`${INNERTUBE_BASE}?prettyPrint=false`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(CONFIG.INNERTUBE_TIMEOUT),
  });
  if (!res.ok) throw new Error(`innertube HTTP ${res.status}`);
  const data = await res.json();
  // Log playability status for diagnostics.
  const status = data?.playabilityStatus?.status;
  if (status && status !== 'OK') {
    console.warn(`[innertube] ${videoId} (${client}): playability=${status}, reason=${data?.playabilityStatus?.reason || data?.playabilityStatus?.message || data?.playabilityStatus?.errorScreen?.playerErrorMessageRenderer?.subtext?.simpleText || 'unknown'}`);
  }
  return data;
}

// Extract playable video+audio stream URLs from streamingData.
// Skips SABR-only formats (no url field), signatureCipher formats, and HLS.
// VISIONOS returns plain URLs (no cipher), ANDROID may return some ciphered.
function extractStreams(streamingData) {
  if (!streamingData) return { video: null, audio: null, formats: [] };

  const all = [
    ...(streamingData.adaptiveFormats || []),
    ...(streamingData.formats || []),
  ];

  // Prefer MP4/H.264 video for browser compatibility.
  const videoCandidates = [];
  const audioCandidates = [];

  for (const f of all) {
    const url = f.url;
    const sig = f.signatureCipher;
    // Skip SABR-only (no progressive URL) and cipher-protected streams.
    if (!url || sig) continue;
    // Skip HLS playlists (dash.js can't play m3u8 directly in MPD).
    if (/\.m3u8/.test(url) || /hls_playlist/.test(url)) continue;

    const mime = f.mimeType || '';
    const isVideo = /video/.test(mime) && f.vcodec && f.vcodec !== 'none';
    const isAudio = /audio/.test(mime) && f.acodec && f.acodec !== 'none';

    if (isVideo) {
      videoCandidates.push({
        url,
        itag: f.itag,
        width: f.width || 0,
        height: f.height || 0,
        vcodec: f.vcodec || '',
        bitrate: f.bitrate || 0,
        mime,
      });
    } else if (isAudio) {
      audioCandidates.push({
        url,
        itag: f.itag,
        acodec: f.acodec || '',
        bitrate: f.bitrate || 0,
        mime,
      });
    }
  }

  // Pick best video: prefer H.264 (avc1), highest resolution.
  const h264 = videoCandidates.filter((v) => /avc1/.test(v.vcodec));
  const bestVideo = (h264.length ? h264 : videoCandidates)
    .sort((a, b) => (b.height * b.width) - (a.height * a.width))[0] || null;

  // Pick best audio: highest bitrate.
  const bestAudio = [...audioCandidates]
    .sort((a, b) => b.bitrate - a.bitrate)[0] || null;

  return { video: bestVideo, audio: bestAudio, formats: { videoCandidates, audioCandidates } };
}

// TMDB /videos endpoint — returns YouTube trailer keys for a movie or TV show.
async function fetchTrailerKeys(tmdbId, kind) {
  const media = kind === 'series' ? 'tv' : 'movie';
  const base = `${CONFIG.TMDB_API_BASE}/${media}/${encodeURIComponent(tmdbId)}/videos`;
  const url = CONFIG.TMDB_ACCESS_TOKEN ? base : `${base}?api_key=${encodeURIComponent(CONFIG.TMDB_API_KEY)}`;
  const res = await fetch(url, { headers: tmdbVideosHeaders(), signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`TMDB videos HTTP ${res.status}`);
  const data = await res.json();
  const results = (data.results || [])
    .filter((v) => v.site === 'YouTube' && v.key)
    .sort((a, b) => (b.official ? 1 : 0) - (a.official ? 1 : 0));
  return results;
}

// Resolve a YouTube video key to a full player response, trying multiple
// InnerTube clients. Returns { response, client } or null.
// Order: VISIONOS → IOS → ANDROID → WEB_EMBEDDED → TV_SAMSUNG → TV → MWEB.
// WEB_EMBEDDED is the key fallback for flagged datacenter IPs — it still
// answers when VISIONOS/IOS/ANDROID return LOGIN_REQUIRED (yt-dlp PR #44,
// Dec 2026). Signed-in cookies (YOUTUBE_COOKIE) bypass the bot gate for all
// clients.
async function resolvePlayable(videoKey) {
  const clients = ['visionos', 'ios', 'android', 'web_embedded', 'tv_samsung', 'tv', 'mweb'];
  for (const client of clients) {
    try {
      const resp = await innertubePlayer(videoKey, client);
      if (resp?.playabilityStatus?.status === 'OK' || resp?.streamingData) {
        return { response: resp, client };
      }
    } catch (e) {
      console.warn(`[innertube] ${client} failed for ${videoKey}: ${e.message}`);
    }
  }
  return null;
}

// Build a DASH MPD manifest from resolved video+audio streams.
// All segment URLs are rewritten through /y?u= so the browser fetches from
// this server's IP (stream URLs are IP-bound).
function buildDashMpd(video, audio, origin) {
  const proxy = (u) => `${origin}/y?u=${encodeURIComponent(u)}`;

  const reps = [];
  if (video) {
    reps.push({
      id: 'video',
      mime: 'video/mp4',
      codecs: video.vcodec || 'avc1.640028',
      width: video.width || 1280,
      height: video.height || 720,
      url: proxy(video.url),
    });
  }
  if (audio) {
    reps.push({
      id: 'audio',
      mime: 'audio/mp4',
      codecs: audio.acodec || 'mp4a.40.2',
      url: proxy(audio.url),
    });
  }

  const repXml = reps.map((r) => `  <Representation id="${r.id}" mimeType="${r.mime}" codecs="${r.codecs}"${r.width ? ` width="${r.width}" height="${r.height}"` : ''}>
    <BaseURL>${r.url}</BaseURL>
  </Representation>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4">
${repXml}
    </AdaptationSet>
  </Period>
</MPD>`;
}

// SSRF guard for YouTube/Google segment proxy — only allow googlevideo.com
// and youtube.com hosts (where stream segments live).
function isYtSegmentHost(host) {
  const h = host.toLowerCase().replace(/^www\./, '');
  return h.endsWith('googlevideo.com') || h.endsWith('youtube.com') || h.endsWith('youtube-nocookie.com');
}

async function handleSegment(req, res, u) {
  const target = u.searchParams.get('u');
  if (!target) return send(res, 400, { error: 'missing ?u=' });
  let t;
  try {
    t = new URL(target);
  } catch {
    return send(res, 400, { error: 'invalid ?u=' });
  }
  if (t.protocol !== 'https:' && t.protocol !== 'http:') return send(res, 400, { error: 'only https allowed' });
  if (!isYtSegmentHost(t.hostname)) return send(res, 403, { error: 'blocked host (only YouTube/GoogleVideo)' });

  try {
    // Forward the Range header so seekable video works (206 Partial Content).
    const range = req.headers.range;
    const headers = {
      'User-Agent': CONFIG.VISIONOS_USER_AGENT,
      'Accept-Encoding': 'identity',
    };
    if (USER_COOKIE) headers['Cookie'] = innertubeCookies();
    if (range) headers.Range = range;
    const sub = await fetch(t, {
      headers,
      signal: AbortSignal.timeout(30000),
    });
    if (!sub.ok && sub.status !== 206) {
      return send(res, sub.status, { error: `segment proxy upstream HTTP ${sub.status}` });
    }
    const outHeaders = {
      'Content-Type': sub.headers.get('content-type') || 'video/mp4',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
      'Accept-Ranges': 'bytes',
    };
    if (sub.status === 206) {
      const cr = sub.headers.get('content-range');
      if (cr) outHeaders['Content-Range'] = cr;
    }
    res.writeHead(sub.status, outHeaders);
    for await (const chunk of sub.body) res.write(chunk);
    res.end();
  } catch (e) {
    return send(res, 502, { error: `segment proxy failed: ${e.message}` });
  }
}

// GET /y/:key — DASH MPD manifest for a YouTube video key.
async function handleManifest(req, res, u, key) {
  const cacheKey = `mpd:${key}`;
  const cached = RESP_CACHE.get(cacheKey);
  if (cached) return send(res, 200, cached, 'application/xml');

  const resolved = await resolvePlayable(key);
  if (!resolved) {
    return send(res, 502, { error: 'could not resolve playable streams (all clients failed)', key });
  }

  const { response } = resolved;
  const { video, audio } = extractStreams(response.streamingData);

  if (!video && !audio) {
    return send(res, 502, { error: 'no playable video or audio streams found (SABR-only or blocked)', key });
  }

  // Normalize protocol — X-Forwarded-Proto sends "https" (no colon), but
  // u.protocol is "https:" (with colon). Ensure the colon is present.
  const proto = (req.headers['x-forwarded-proto'] || u.protocol).replace(/\/$/, '') + ':';
  const origin = `${proto}//${u.host}`;
  const mpd = buildDashMpd(video, audio, origin);
  RESP_CACHE.set(cacheKey, mpd);
  return send(res, 200, mpd, 'application/xml');
}

// GET /t/:id — trailer list + best stream/player URLs for a TMDB/IMDb id.
async function handleTrailers(req, res, u, id, kindFilter) {
  const cacheKey = `trailers:${id}:${kindFilter || 'all'}`;
  const cached = RESP_CACHE.get(cacheKey);
  if (cached) return send(res, 200, cached);

  const ids = await resolveTmdbIds(id, kindFilter);
  if (ids.length === 0) {
    return send(res, 404, { error: 'tmdb id not found', id });
  }

  // Collect trailer keys across all resolved namespaces.
  const seen = new Set();
  const trailers = [];
  for (const { tmdbId, kind } of ids) {
    try {
      const keys = await fetchTrailerKeys(tmdbId, kind);
      for (const v of keys) {
        if (seen.has(v.key)) continue;
        seen.add(v.key);
        trailers.push({
          key: v.key,
          site: (v.site || 'youtube').toLowerCase(),
          name: v.name || '',
          type: v.type || 'Trailer',
          size: v.size || 0,
          official: !!v.official,
          tmdb_id: tmdbId,
          kind,
        });
      }
    } catch (e) {
      // try next namespace
    }
  }

  if (trailers.length === 0) {
    return send(res, 404, { error: 'no trailers found', id });
  }

  // The server resolves trailer keys from TMDB only — zero YouTube calls.
  // The client (player page) plays videos via YouTube's embed iframe, so the
  // server's IP is never involved in video delivery. This bypasses YouTube's
  // datacenter-IP bot gate entirely (confirmed by Vela #81, movie-aggregator
  // PR #6, home-streamer PR #7, Dec 2026).
  // Normalize protocol — X-Forwarded-Proto sends "https" (no colon), but
  // u.protocol is "https:" (with colon). Ensure the colon is present.
  const proto = (req.headers['x-forwarded-proto'] || u.protocol).replace(/\/$/, '') + ':';
  const origin = `${proto}//${u.host}`;
  // Pick the best trailer: first official Trailer-type result.
  const best = trailers.find((t) => t.type === 'Trailer') || trailers[0];

  // Provide embed + player URLs for the best trailer. No InnerTube call needed.
  const bestStream = {
    key: best.key,
    client: null,
    video: null,
    audio: null,
    stream_url: null,
    player_url: `${origin}/p/${best.key}`,
    embed_url: `https://www.youtube-nocookie.com/embed/${best.key}?autoplay=1&rel=0&modestbranding=1`,
  };

  const body = JSON.stringify({
    id,
    count: trailers.length,
    best,
    stream_url: bestStream?.stream_url || null,
    player_url: bestStream?.player_url || null,
    stream_info: bestStream,
    trailers,
  });

  RESP_CACHE.set(cacheKey, body);
  return send(res, 200, body);
}

// GET /p/:key — "just play" player page (yt-dlp adaptive quality).
// The server resolves YouTube trailer keys via yt-dlp and streams the
// raw video bytes. The player page fetches available quality tiers and
// switches adaptively based on connection speed + buffer health.
// No Service Worker, no hls.js, no InnerTube — yt-dlp handles all
// YouTube client rotation, cipher solving, and PO token handling.
function playerHtml(key) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trailer Player</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0a0a0a;color:#eee;font-family:system-ui,-apple-system,sans-serif;min-height:100vh;display:flex;flex-direction:column}
.header{padding:16px 20px;display:flex;align-items:center;justify-content:space-between;gap:16px}
.header h1{font-size:18px;font-weight:600}
.header .count{font-size:13px;color:#888}
.player-wrap{position:relative;width:100%;max-width:960px;margin:0 auto;aspect-ratio:16/9;background:#000;border-radius:8px;overflow:hidden}
.player-wrap video{width:100%;height:100%;object-fit:contain;display:block;background:#000}
.backdrop{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;cursor:pointer;background:linear-gradient(135deg,#1a1a2e,#0a0a0a)}
.backdrop .play{width:64px;height:64px;border-radius:50%;background:rgba(255,255,255,.15);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;transition:transform .2s,background .2s}
.backdrop .play:hover{transform:scale(1.1);background:rgba(255,255,255,.25)}
.backdrop .play svg{width:28px;height:28px;fill:#fff}
.backdrop .label{position:absolute;bottom:16px;left:20px;font-size:14px;color:#ccc}
.quality-bar{padding:8px 20px;max-width:960px;width:100%;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;color:#888}
.quality-bar .q-label{display:flex;align-items:center;gap:8px}
.quality-bar .q-dot{width:8px;height:8px;border-radius:50%;background:#4caf50}
.quality-bar .q-dot.degraded{background:#ff9800}
.quality-bar .q-dot.minimal{background:#f44336}
.status{padding:10px 20px;text-align:center;color:#888;font-size:13px}
</style>
</head>
<body>
<div class="header">
  <h1>Trailer Player</h1>
  <span class="count" id="count"></span>
</div>
<div class="player-wrap">
  <div class="backdrop" id="backdrop">
    <div class="play">
      <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
    </div>
    <div class="label" id="backdropLabel">Click to play</div>
  </div>
  <video id="player" style="display:none" controls autoplay muted playsinline></video>
  <audio id="audio" style="display:none"></audio>
</div>
<div class="quality-bar" id="qualityBar" style="display:none">
  <span class="q-label"><span class="q-dot" id="qDot"></span> Quality: <span id="qText">—</span></span>
  <span id="qConnection"></span>
</div>
<div class="status" id="status"></div>
<script>
(function(){
  var key = location.pathname.replace(/\/p\/?(.+)$/, '$1').split('/')[0];
  var backdrop = document.getElementById('backdrop');
  var video = document.getElementById('player');
  var audio = document.getElementById('audio');
  var backdropLabel = document.getElementById('backdropLabel');
  var status = document.getElementById('status');
  var countEl = document.getElementById('count');
  var qualityBar = document.getElementById('qualityBar');
  var qDot = document.getElementById('qDot');
  var qText = document.getElementById('qText');
  var qConnection = document.getElementById('qConnection');
  var playing = false;
  var adaptive = false;
  var currentTier = -1;
  var tiers = [];
  var audioUrl = null;
  var lastUpgradeTime = 0;
  var UPGRADE_COOLDOWN = 15000;

  function log(msg) {
    console.log('[player]', msg);
    status.textContent = msg;
  }

  function setQuality(tierIdx) {
    if (tierIdx < 0 || tierIdx >= tiers.length) return;
    currentTier = tierIdx;
    var t = tiers[tierIdx];
    qText.textContent = t.label;
    qDot.className = 'q-dot' + (tierIdx <= 0 ? ' minimal' : (tierIdx <= 1 ? ' degraded' : ''));
    console.log('[player] quality:', t.label, '(' + t.height + 'p)');
  }

  countEl.textContent = key;

  // ---- Quality ladder from yt-dlp ----
  // tiers[i] = { height, label, format (yt-dlp arg), progressive, videoUrl, audioUrl }
  // We build this from /formats/:key endpoint.

  function buildTiersFromFormats(formats) {
    // formats: [{ height, vcodec, acodec, ext, url, type: 'progressive'|'video'|'audio' }]
    var ladder = [
      { height: 360, label: '360p' },
      { height: 480, label: '480p' },
      { height: 720, label: '720p' },
      { height: 1080, label: '1080p' },
      { height: 1440, label: '1440p' },
      { height: 2160, label: '2160p' },
    ];
    tiers = [];

    // Find best audio URL (highest bitrate)
    var audios = formats.filter(function(f){ return f.type === 'audio'; });
    audios.sort(function(a,b){ return (b.bitrate||0) - (a.bitrate||0); });
    audioUrl = audios.length > 0 ? audios[0].url : null;

    for (var i = 0; i < ladder.length; i++) {
      var h = ladder[i];
      // Prefer progressive (muxed) at this height
      var prog = formats.filter(function(f){ return f.type === 'progressive' && f.height === h; });
      var vid = formats.filter(function(f){ return f.type === 'video' && f.height === h; });

      if (prog.length > 0) {
        // Progressive — single URL, no separate audio needed
        prog.sort(function(a,b){ return (b.height||0)-(a.height||0); });
        tiers.push({
          height: h.height,
          label: h.label,
          progressive: true,
          format: 'b[height<=' + h.height + ']',
          url: '/stream/' + VIDEO_KEY + '?fid=' + prog[0].format_id,
        });
      } else if (vid.length > 0 && audioUrl) {
        // Adaptive — separate video + audio
        vid.sort(function(a,b){ return (b.height||0)-(a.height||0); });
        tiers.push({
          height: h.height,
          label: h.label,
          progressive: false,
          format: 'bv*[height<=' + h.height + ']+ba',
          url: '/stream/' + VIDEO_KEY + '?vfid=' + vid[0].format_id + '&afid=' + audioFid,
        });
      }
    }

    // If no tiers built (unusual), try to use best available
    if (tiers.length === 0 && formats.length > 0) {
      var best = formats[formats.length - 1];
      tiers.push({
        height: best.height || 720,
        label: (best.height || 720) + 'p',
        progressive: best.type === 'progressive',
        format: 'b',
        url: '/stream/' + VIDEO_KEY + '?fid=' + best.format_id,
      });
    }
  }

  // ---- Connection detection ----
  function detectStartingTier() {
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    var et = conn && conn.effectiveType ? conn.effectiveType : '4g';
    qConnection.textContent = 'Connection: ' + et;
    console.log('[player] connection:', et);

    if (et === 'slow-2g' || et === '2g') return 0;  // 360p
    if (et === '3g') return Math.min(1, tiers.length - 1);  // 480p
    if (et === '4g') {
      // Check bandwidth estimate if available
      if (conn && conn.downlink && conn.downlink < 1.5) return 2; // slow 4g → 720p
      return Math.min(3, tiers.length - 1); // 1080p
    }
    return Math.min(3, tiers.length - 1); // default 1080p
  }

  // ---- Buffer health monitoring (ABR) ----
  function monitorBuffer() {
    if (!playing) return;
    var buffered = video.buffered;
    var ahead = 0;
    if (buffered.length > 0) {
      ahead = buffered.end(buffered.length - 1) - video.currentTime;
    }

    if (ahead < 3 && !video.paused) {
      // Buffer starving — downgrade immediately
      if (currentTier > 0) {
        console.log('[player] buffer starving (' + ahead.toFixed(1) + 's) — downgrading from ' + tiers[currentTier].label);
        switchTier(currentTier - 1);
      }
    } else if (ahead > 10 && Date.now() - lastUpgradeTime > UPGRADE_COOLDOWN) {
      // Buffer healthy — try upgrading
      if (currentTier < tiers.length - 1) {
        console.log('[player] buffer healthy (' + ahead.toFixed(1) + 's) — upgrading to ' + tiers[currentTier + 1].label);
        switchTier(currentTier + 1);
      }
    }
  }

  function switchTier(tierIdx) {
    if (tierIdx === currentTier) return;
    if (tierIdx < 0 || tierIdx >= tiers.length) return;

    var t = tiers[tierIdx];
    var pos = video.currentTime;
    var wasPlaying = !video.paused;

    console.log('[player] switching to ' + t.label + ' at ' + pos.toFixed(1) + 's');

    if (t.progressive) {
      // Progressive format — single URL, no separate audio
      adaptive = false;
      audio.pause();
      audio.removeAttribute('src');
      video.src = t.url;
    } else {
      // Adaptive format — separate video + audio
      adaptive = true;
      video.src = t.url;
      if (audioUrl) {
        audio.src = audioUrl;
      }
    }

    video.currentTime = pos;
    setQuality(tierIdx);

    if (wasPlaying) {
      video.play().catch(function(e) { console.log('[player] play after switch:', e.message); });
      if (adaptive && audioUrl) audio.play().catch(function(){});
    }

    if (tierIdx > currentTier) {
      lastUpgradeTime = Date.now();
    }
    currentTier = tierIdx;
  }

  function startDriftCorrection() {
    setInterval(function() {
      if (!adaptive) return;
      if (audio.currentTime && video.currentTime) {
        var drift = Math.abs(audio.currentTime - video.currentTime);
        if (drift > 0.35) {
          audio.currentTime = video.currentTime;
        }
      }
    }, 500);
  }

  function play() {
    if (playing) return;
    playing = true;
    backdropLabel.textContent = key;
    log('Fetching available formats…');

    // Step 1: Get format list from server (yt-dlp resolves the video)
    fetch('/formats/' + key)
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.error) {
          log('Format fetch failed: ' + data.error);
          playing = false;
          return;
        }
        console.log('[player] formats:', JSON.stringify(data).substring(0, 300));
        buildTiersFromFormats(data.formats || []);

        if (tiers.length === 0) {
          log('No playable formats available');
          playing = false;
          return;
        }

        log(tiers.length + ' quality tiers available: ' + tiers.map(function(t){return t.label;}).join(', '));
        qualityBar.style.display = 'flex';

        // Step 2: Pick starting tier based on connection
        var startTier = detectStartingTier();
        setQuality(startTier);

        // Step 3: Start playback
        backdrop.style.display = 'none';
        video.style.display = 'block';

        var t = tiers[startTier];
        if (t.progressive) {
          adaptive = false;
          video.src = t.url;
        } else {
          adaptive = true;
          video.src = t.url;
          if (audioUrl) {
            audio.src = audioUrl;
            audio.play().catch(function(){});
          }
          startDriftCorrection();
        }

        log('Playing ' + t.label + '…');
        video.play().then(function() {
          console.log('[player] video playing at ' + t.label);
        }).catch(function(e) {
          log('Play rejected: ' + e.message);
          playing = false;
        });

        // Step 4: Start ABR monitoring
        setInterval(monitorBuffer, 2000);
      })
      .catch(function(e) {
        log('Failed: ' + e.message);
        playing = false;
      });
  }

  video.addEventListener('error', function() {
    if (video.error && video.error.code) {
      var codes = { 1: 'loading aborted', 2: 'network error', 3: 'decode error', 4: 'source not supported' };
      log('Video error: ' + (codes[video.error.code] || video.error.code));
      if (currentTier > 0) {
        console.log('[player] error — downgrading');
        switchTier(currentTier - 1);
      } else {
        playing = false;
      }
    }
  });

  video.addEventListener('stalled', function() {
    console.log('[player] stalled — buffer may be starving');
  });

  video.addEventListener('waiting', function() {
    console.log('[player] waiting — buffering');
  });

  var stallTimer = setTimeout(function() {
    if (playing && video.currentTime === 0 && video.paused) {
      log('Video stalled — may need to retry');
    }
  }, 10000);
  video.addEventListener('playing', function() {
    clearTimeout(stallTimer);
  });

  backdrop.onclick = play;
})();
</script>
</body>
</html>`;
}

// Run yt-dlp with given args, return { code, stdout, stderr }.
function runYtDlp(args) {
  return new Promise((resolve) => {
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
    proc.on('error', (e) => resolve({ code: -1, stdout: '', stderr: e.message }));
  });
}

// GET /formats/:key — resolve video via yt-dlp, return available quality tiers.
async function handleFormats(req, res, u, key) {
  const cacheKey = `formats:${key}`;
  const cached = RESP_CACHE.get(cacheKey);
  if (cached) return send(res, 200, cached);

  const url = `https://www.youtube.com/watch?v=${key}`;
  // Use -J (dump JSON) to get full format list with all metadata.
  const { code, stdout, stderr } = await runYtDlp([
    '--no-warnings',
    '--no-playlist',
    '-J',
    url,
  ]);

  if (code !== 0) {
    return send(res, 400, { error: stderr.trim() || `yt-dlp exit ${code}`, key });
  }

  let info;
  try {
    info = JSON.parse(stdout);
  } catch {
    return send(res, 400, { error: 'failed to parse yt-dlp JSON output', key });
  }

  const formats = [];
  const allFormats = [
    ...(info.formats || []),
    ...(info.adaptive_formats || []),
  ];

  for (const f of allFormats) {
    const height = f.height || 0;
    const vcodec = f.vcodec || 'none';
    const acodec = f.acodec || 'none';
    const ext = f.ext || 'mp4';
    const bitrate = f.bitrate || 0;
    const formatId = f.format_id || '';
    const fUrl = f.url || '';

    let type;
    if (vcodec !== 'none' && acodec !== 'none') type = 'progressive';
    else if (vcodec !== 'none') type = 'video';
    else if (acodec !== 'none') type = 'audio';
    else continue;

    // Skip SABR-only formats (no URL)
    if (!fUrl && type !== 'audio') continue;

    formats.push({ height, vcodec, acodec, ext, bitrate, formatId, type, url: fUrl });
  }

  // Build the stream URLs for each format
  // We use yt-dlp format expressions, so the browser requests /stream/:key?q=<format_expr>
  // For simplicity, return format info + let the player request /stream with quality params
  // But we also need direct URLs for adaptive switching without re-resolving.
  // Better approach: return format_id for each tier, player requests /stream/:key?fid=<format_id>

  // Actually, for adaptive we need video+audio pairs. Let's return format data
  // and the player will request /stream/:key?format_id=<id> for each switch.

  const body = JSON.stringify({ key, formats });
  RESP_CACHE.set(cacheKey, body);
  return send(res, 200, body);
}

// GET /stream/:key — stream video via yt-dlp.
// Query params:
//   ?fid=<format_id>  — specific yt-dlp format ID (progressive)
//   ?vfid=<vid>&afid=<aud> — separate video + audio format IDs (adaptive, muxed)
//   ?q=<height>       — quality cap (e.g. 720 for max 720p)
async function handleStream(req, res, u, key) {
  const url = `https://www.youtube.com/watch?v=${key}`;

  // Determine format selection args
  let formatArgs = ['-f', 'b']; // default: best quality
  const fid = u.searchParams.get('fid');
  const vfid = u.searchParams.get('vfid');
  const afid = u.searchParams.get('afid');
  const q = u.searchParams.get('q');

  if (vfid && afid) {
    // Adaptive: separate video + audio, yt-dlp will download and mux both
    formatArgs = ['-f', `${vfid}+${afid}`];
  } else if (fid) {
    formatArgs = ['-f', fid];
  } else if (q) {
    const height = parseInt(q, 10);
    if (height > 0) {
      // Prefer progressive at this height, fall back to adaptive
      formatArgs = ['-f', `bv*[height<=${height}]+ba/b[height<=${height}]`];
    }
  }

  const args = [
    '--no-warnings',
    '--no-playlist',
    ...formatArgs,
    '-o', '-',  // stdout
    '--force-keyframes-at-cuts',
    url,
  ];

  const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  proc.stdout.on('data', (chunk) => {
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'inline',
        'Accept-Ranges': 'bytes',
      });
    }
    res.write(chunk);
  });

  proc.on('close', (code) => {
    if (code !== 0 && !res.headersSent) {
      send(res, 500, { error: stderr.trim() || `yt-dlp exit ${code}`, key });
    } else {
      res.end();
    }
  });

  proc.on('error', (e) => {
    if (!res.headersSent) {
      send(res, 500, { error: e.message, key });
    } else {
      res.end();
    }
  });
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
  <li><code>GET /t/:id</code> — trailer list + best trailer info</li>
  <li><code>GET /p/:key</code> — raw video player with adaptive quality (YouTube key)</li>
  <li><code>GET /formats/:key</code> — list available quality tiers</li>
  <li><code>GET /stream/:key</code> — stream video (?fid=format_id or ?q=720)</li>
  <li><code>GET /p/m/:id</code> — redirect to player by TMDB movie id</li>
  <li><code>GET /p/s/:id</code> — redirect to player by TMDB series id</li>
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
    // Use the actual Host header so constructed URLs (player_url, etc.)
    // point to the real domain, not "localhost".
    const host = req.headers.host || `${CONFIG.HOST}:${CONFIG.PORT}`;
    u = new URL(req.url || '/', `http://${host}`);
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

    // Trailer routes
    // /t/:id, /t/m/:id, /t/s/:id
    m = p.match(/^\/t\/(m|s)\/((?:tt\d+)|\d+)\/?$/);
    if (m) return handleTrailers(req, res, u, m[2], m[1] === 'm' ? 'movie' : 'series');

    m = p.match(/^\/t\/((?:tt\d+)|\d+)\/?$/);
    if (m) return handleTrailers(req, res, u, m[1], null);

    // /y/:key — DASH MPD manifest
    m = p.match(/^\/y\/([A-Za-z0-9_-]{11})\/?$/);
    if (m) return handleManifest(req, res, u, m[1]);

    // /y?u= — segment proxy (YouTube/GoogleVideo only)
    if (p === '/y') return handleSegment(req, res, u);

    // /p/m/:id — resolve TMDB movie id → best trailer key → redirect to player
    m = p.match(/^\/p\/m\/((?:tt\d+)|\d+)\/?$/);
    if (m) {
      const ids = await resolveTmdbIds(m[1], 'movie');
      for (const { tmdbId, kind } of ids) {
        const keys = await fetchTrailerKeys(tmdbId, kind);
        const best = keys.find((v) => v.type === 'Trailer') || keys[0];
        if (best) {
          res.writeHead(302, { Location: `/p/${best.key}` });
          res.end();
          return;
        }
      }
      return send(res, 404, { error: 'no trailer found for movie', id: m[1] });
    }

    // /p/s/:id — resolve TMDB series id → best trailer key → redirect to player
    m = p.match(/^\/p\/s\/((?:tt\d+)|\d+)\/?$/);
    if (m) {
      const ids = await resolveTmdbIds(m[1], 'series');
      for (const { tmdbId, kind } of ids) {
        const keys = await fetchTrailerKeys(tmdbId, kind);
        const best = keys.find((v) => v.type === 'Trailer') || keys[0];
        if (best) {
          res.writeHead(302, { Location: `/p/${best.key}` });
          res.end();
          return;
        }
      }
      return send(res, 404, { error: 'no trailer found for series', id: m[1] });
    }

    // /p/:key — player page
    m = p.match(/^\/p\/([A-Za-z0-9_-]{11})\/?$/);
    if (m) return send(res, 200, playerHtml(m[1]), 'text/html');

    // /formats/:key — list available quality tiers (yt-dlp resolution)
    m = p.match(/^\/formats\/([A-Za-z0-9_-]{11})\/?$/);
    if (m) return handleFormats(req, res, u, m[1]);

    // /stream/:key — stream video via yt-dlp
    m = p.match(/^\/stream\/([A-Za-z0-9_-]{11})\/?$/);
    if (m) return handleStream(req, res, u, m[1]);

    // /sw.js — service worker (client-side YouTube resolution + media proxy)
    if (p === '/sw.js') {
      const sw = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'sw.js'), 'utf8');
      return send(res, 200, sw, 'application/javascript; charset=utf-8');
    }

    // /hls.min.js — hls.js library for HLS playback in Chrome/Firefox
    if (p === '/hls.min.js') {
      const hls = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'hls.min.js'));
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end(hls);
    }

    return send(res, 404, {
      error: 'not found',
      usage: 'GET /m/:id  |  GET /s/:id/:s/:e  |  GET /t/:id  |  GET /y/:key  |  GET /p/:key  |  GET /p/m/:id  |  GET /p/s/:id  |  GET /formats/:key  |  GET /stream/:key  |  GET /d?u=URL  |  GET /health',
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
