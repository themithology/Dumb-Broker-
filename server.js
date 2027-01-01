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
import { spawn, spawnSync } from 'node:child_process';
import { URL } from 'node:url';
import { createWriteStream, createReadStream, mkdirSync, existsSync, chmodSync, writeFileSync, readFileSync, openSync, readSync, closeSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const UA = 'subtitles-api/1.0 (+https://github.com/)';
const VERSION = '1.1.0'; // trailers: /p fix + /t/m + /t/s disambiguation routes

// --------------------------------------------------------------------------
// Config (all from environment; nothing deployment-specific is hardcoded)
// --------------------------------------------------------------------------
const CONFIG = {
  PORT: Number(process.env.PORT) || Number(process.env.SERVER_PORT) || 3000,
  HOST: process.env.HOST || '0.0.0.0',
  TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178', // hardcoded (repo is private)
  TMDB_ACCESS_TOKEN: process.env.TMDB_ACCESS_TOKEN || '', // v4 bearer token
  TMDB_API_BASE: (process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/+$/, ''),
  // Default to two keyless Stremio subtitle addons (no key, no config needed).
  // Override with UPSTREAM_BASE env var to add/remove sources.
  UPSTREAM_BASE: (process.env.UPSTREAM_BASE || 'https://opensubtitles-v3.strem.io,https://subtitles.website/stremio')
    .split(',')
    .map((s) => s.trim().replace(/\/manifest\.json$/, '').replace(/\/+$/, ''))
    .filter(Boolean),
  // Default to ALL languages (empty = no language filter). Set LANGS to
  // restrict the default, e.g. LANGS=en,es. ?langs= on the request overrides this.
  LANGS: (process.env.LANGS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  CACHE_TTL: Number(process.env.CACHE_TTL) || 3600, // seconds, final responses
  TMDB_CACHE_TTL: Number(process.env.TMDB_CACHE_TTL) || 86400, // seconds
  UPSTREAM_TIMEOUT: Number(process.env.UPSTREAM_TIMEOUT) || 20000,
  SUBS_PER_LANG: Number(process.env.SUBS_PER_LANG) || 5, // top N subtitles kept per language
  // ---- Trailers (yt-dlp + bgutil POT sidecar, self-provisioning) ----
  // The server auto-downloads yt-dlp + the Rust bgutil-pot sidecar + plugin
  // into ./deps on first startup. Set AUTO_PROVISION=0 to skip.
  AUTO_PROVISION: process.env.AUTO_PROVISION !== '0',
  DEPS_DIR: process.env.DEPS_DIR || path.join(__dirname, 'deps'),
  // Path to the yt-dlp executable. Auto-downloaded if not found.
  YTDLP_PATH: process.env.YTDLP_PATH || path.join(__dirname, 'deps', 'yt-dlp'),
  // Path to the bgutil-pot (Rust) binary. Auto-downloaded if not found.
  BGUTIL_POT_PATH: process.env.BGUTIL_POT_PATH || path.join(__dirname, 'deps', 'bgutil-pot'),
  // Path to ffmpeg binary. Needed to merge adaptive (bestvideo+bestaudio)
  // formats. Auto-downloaded as a static build if not found on PATH.
  FFMPEG_PATH: process.env.FFMPEG_PATH || path.join(__dirname, 'deps', 'ffmpeg'),
  // URL of the bgutil PO-token sidecar. Auto-started on port 4416.
  POT_PROVIDER_URL: process.env.POT_PROVIDER_URL || 'http://127.0.0.1:4416',
  // yt-dlp extraction/download timeout (ms). Must be longer than the sum
  // of yt-dlp's --socket-timeout (20s) plus extraction + download time.
  // 5 minutes gives ample room for a full download.
  YTDLP_TIMEOUT: Number(process.env.YTDLP_TIMEOUT) || 300000,
  // Path to a Netscape cookies.txt file for yt-dlp (bypasses YouTube
  // bot-check IP blocks on datacenter IPs). Optional — leave empty if
  // not needed.
  YTDLP_COOKIES: process.env.YTDLP_COOKIES || '',
  // Proxy for yt-dlp requests (SOCKS5 or HTTP). This is the most reliable
  // fix for YouTube's datacenter-IP bot-check: route through Cloudflare
  // WARP (free, YouTube doesn't block Cloudflare IPs) or a residential
  // proxy. Example: socks5://127.0.0.1:1080 (wireproxy/WARP) or
  // http://user:pass@host:port (residential proxy). Leave empty for no proxy.
  YTDLP_PROXY: process.env.YTDLP_PROXY !== undefined ? process.env.YTDLP_PROXY : 'socks5://127.0.0.1:40000',
  // ---- WARP (userspace WireGuard via wgcf + wireproxy) ----
  // No root, no systemd, no D-Bus required. wgcf registers a free
  // Cloudflare WARP account and generates a WireGuard config; wireproxy
  // runs a userspace WireGuard client that exposes a SOCKS5 proxy.
  // Both binaries are auto-downloaded from GitHub releases into DEPS_DIR.
  WARP_DIR: process.env.WARP_DIR || path.join(__dirname, 'deps', 'warp'),
  WARP_PROXY_HOST: process.env.WARP_PROXY_HOST || '127.0.0.1',
  WARP_PROXY_PORT: Number(process.env.WARP_PROXY_PORT) || 40000,
  WARP_ENABLED: process.env.WARP_ENABLED !== '0',
  // ---- Piped API (primary trailer streaming path) ----
  // Piped is a YouTube frontend with a free, unauthenticated REST API.
  // /streams/{videoId} returns proxied stream URLs - the YouTube extraction
  // happens on Piped's servers, not yours. This bypasses YouTube's IP-based
  // bot-gate entirely. Used as the primary path before yt-dlp fallback.
  // Verified-alive instances (Dec 2026): most of the public list is dead.
  // Override with PIPED_INSTANCES (comma-separated URLs).
  PIPED_INSTANCES: (process.env.PIPED_INSTANCES || 'https://api.piped.private.coffee,https://pipedapi.ducks.party').split(',').map(s => s.trim()).filter(Boolean),
  // ---- Invidious API (secondary fallback after Piped) ----
  // Similar to Piped but different API format. /api/v1/videos/{id}?local=true
  // returns adaptiveFormats with proxied URLs. Verified-alive instances (Dec 2026).
  INVIDIOUS_INSTANCES: (process.env.INVIDIOUS_INSTANCES || 'https://iv.catgirl.cloud,https://invidious.ritoge.com,https://inv.thepixora.com').split(',').map(s => s.trim()).filter(Boolean),
  // Timeout for Piped/Invidious API metadata requests (ms). Short - fail fast and try next instance.
  PIPED_TIMEOUT: Number(process.env.PIPED_TIMEOUT) || 8000,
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
  // The /external_ids endpoint is the correct, dedicated way to get imdb_id
  // for both movies and TV. (The details endpoint /movie/{id} happens to
  // include imdb_id, but /tv/{id} is not reliable for it.)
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
// 1b. TMDB id / IMDb id -> trailer list
// --------------------------------------------------------------------------
// TMDB stores trailers as YouTube/Vimeo embed keys (it does NOT provide
// streamable video files or HLS manifests). We return the embed sources;
// the built-in /p player plays them with adaptive quality via the native
// YouTube / Vimeo player APIs, which adapt bitrate to bandwidth.
function tmdbVideosUrl(tmdbId, kind) {
  const media = kind === 'series' ? 'tv' : 'movie';
  const base = `${CONFIG.TMDB_API_BASE}/${media}/${encodeURIComponent(tmdbId)}/videos`;
  return CONFIG.TMDB_ACCESS_TOKEN ? base : `${base}?api_key=${encodeURIComponent(CONFIG.TMDB_API_KEY)}`;
}
function tmdbVideosHeaders() {
  return CONFIG.TMDB_ACCESS_TOKEN ? { Authorization: `Bearer ${CONFIG.TMDB_ACCESS_TOKEN}` } : {};
}

// Resolve an id to TMDB movie/tv ids. TMDB ids are used directly; IMDb ids
// go through the /find endpoint with external_source=imdb_id.
// kindFilter: 'movie' | 'series' | null — when set, only returns that kind.
async function resolveTmdbIds(id, kindFilter) {
  const cacheKey = `find:${id}:${kindFilter || 'all'}`;
  const cached = TMDB_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const out = [];
  try {
    if (/^\d+$/.test(id)) {
      // TMDB id — try movie, then tv (ids are separate namespaces).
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

// Fetch + normalize trailers for one TMDB movie/tv id.
async function fetchTrailers(tmdbId, kind) {
  try {
    const res = await fetch(tmdbVideosUrl(tmdbId, kind), {
      headers: tmdbVideosHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { trailers: [], error: `TMDB videos: HTTP ${res.status}` };
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    const trailers = results
      .filter((v) => v && (v.key || v.id))
      .map((v) => {
        const site = (v.site || '').toLowerCase();
        const key = v.key || v.id;
        // embed URLs for the built-in player
        const embedUrl = site === 'vimeo'
          ? `https://player.vimeo.com/video/${key}`
          : `https://www.youtube.com/embed/${key}`;
        const watchUrl = site === 'vimeo' ? `https://vimeo.com/${key}` : `https://www.youtube.com/watch?v=${key}`;
        return {
          id: v.id || key,
          site: site || 'youtube',
          type: v.type || '',
          name: v.name || '',
          key,
          size: v.size || 0,
          official: !!v.official,
          published_at: v.published_at || null,
          url: watchUrl,
          embed_url: embedUrl,
          tmdb_id: tmdbId,
          kind,
        };
      });
    return { trailers, error: null };
  } catch (e) {
    return { trailers: [], error: `TMDB videos request failed: ${e.message}` };
  }
}

// Pick the best trailer to auto-play: official first, then type=Trailer,
// then highest resolution.
function pickBest(trailers) {
  return [...trailers].sort((a, b) => {
    if (a.official !== b.official) return a.official ? -1 : 1;
    const at = a.type === 'Trailer' ? 0 : 1;
    const bt = b.type === 'Trailer' ? 0 : 1;
    if (at !== bt) return at - bt;
    return (b.size || 0) - (a.size || 0);
  })[0];
}

// Probe each YouTube trailer with yt-dlp and return the first key that
// actually returns playable formats. Some trailer videos are IP-blocked by
// YouTube on datacenter IPs (bot-check), which would otherwise cause a black
// screen. The yt-dlp cache (1h) makes repeated probes cheap.
async function findPlayableTrailer(trailers) {
  // Try each YouTube trailer with yt-dlp (through WARP proxy if configured)
  // and return the first one that returns playable formats. With WARP,
  // yt-dlp gets a Cloudflare IP that YouTube doesn't block, so downloads work.
  const ytTrailers = trailers.filter((t) => t.site === 'youtube' && t.key);
  for (const yt of ytTrailers) {
    try {
      const info = await ytdlExtract(yt.key);
      if (info && info.formats && info.formats.length > 0) {
        return yt;
      }
    } catch (e) {
      console.error(`[player] yt-dlp probe failed for ${yt.key}: ${e.message}`);
    }
  }
  // Fallback: return first YouTube trailer even if probe failed (the
  // player page will still try to stream it — /y/:key handles errors gracefully).
  return ytTrailers[0] || null;
}

// --------------------------------------------------------------------------
// 1c. yt-dlp -> adaptive DASH stream (trailers "just play")
// --------------------------------------------------------------------------
// YouTube now requires a Proof-of-Origin (PO) token for every InnerTube client
// to return playable streams, so raw InnerTube calls fail (400/403/UNPLAYABLE).
// We delegate extraction to yt-dlp, which handles PO tokens via the bgutil
// sidecar and returns deciphered, directly-playable adaptive format URLs. We
// turn those into a DASH MPD manifest and proxy every segment through the
// server, so the browser plays true adaptive bitrate with NO quality control.
const YT_HOST_RE = /(^|\.)((googlevideo|youtube|ytimg|googleusercontent)\.[a-z]+)$/;
const YT_CACHE = makeCache(60 * 60 * 1000); // yt-dlp responses, 1h (URLs expire)

// Run yt-dlp to extract the adaptive format URLs for a YouTube video key.
// yt-dlp needs the bgutil PO-token sidecar for YouTube's attestation wall.
// Player client ladder. Order matters:
// 1. web_embedded — designed for embedding videos in web pages (our exact
//    use case). No PO token required, returns simple non-DRM segment URLs.
// 2. tv_downgraded — no PO token required, downgraded TV client.
// 3. android_vr — no PO token required, but VIP format URLs that may 403
//    at the segment level on datacenter IPs.
// 4. default — web client with POT provider (most likely bot-checked).
// YouTube applies bot checks differently per client — a video blocked on
// one may load on another.
const YT_CLIENT_LADDER = ['web_embedded', 'tv_downgraded', 'android_vr', 'default'];

// User-Agent per player client. Format URLs are signed for the client that
// extracted them — the segment proxy MUST send the matching UA or YouTube
// returns 403. These are the UAs yt-dlp itself uses per client.
const YT_CLIENT_UA = {
  web_embedded: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  tv_downgraded: 'Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15',
  android_vr: 'com.google.android.apps.youtube.vr.oculus/1.61.44 (Linux; U; Android 12; eureka-user Build/SQ3A.220605.009.A1) gzip',
  default: UA,
};

// Additional headers that VIP format URLs (fvip) require. YouTube returns
// 403 on segment requests without these, even with a matching User-Agent.
// These are the headers yt-dlp itself sends per client.
const YT_CLIENT_ORIGIN = {
  web_embedded: 'https://www.youtube.com',
  tv_downgraded: 'https://www.youtube.com',
  android_vr: 'https://www.youtube.com',
  default: '',
};

const YT_CLIENT_REFERER = {
  web_embedded: 'https://www.youtube.com/',
  tv_downgraded: 'https://www.youtube.com/',
  android_vr: 'https://www.youtube.com/',
  default: '',
};

// Run yt-dlp once with a specific player client. Returns { stdout, stderr, code }.
function runYtDlp(key, playerClient) {
  const url = `https://www.youtube.com/watch?v=${key}`;
  const args = ['-J', '--no-playlist', '--no-warnings', '--no-cache', '--no-part',
    // TLS fingerprinting: makes requests look like real Chrome, bypassing
    // YouTube's TLS-level bot detection (datacenter IPs get flagged on
    // TLS JA3 fingerprint before any player client is even tried).
    '--impersonate', 'chrome',
    // Slow down requests to avoid triggering rate-limit bot checks.
    '--sleep-requests', '1',
  ];
  // Point yt-dlp at the provisioned plugin directory so it loads the POT provider.
  const pluginDir = path.join(CONFIG.DEPS_DIR, 'plugins');
  if (existsSync(pluginDir)) {
    args.push('--plugin-dirs', pluginDir);
  }
  // Player client selection. "default" means no --extractor-args for player_client,
  // letting yt-dlp use its built-in default (web) + POT provider.
  if (playerClient !== 'default') {
    args.push('--extractor-args', `youtube:player_client=${playerClient}`);
  }
  if (CONFIG.POT_PROVIDER_URL) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${CONFIG.POT_PROVIDER_URL}`);
  }
  // WARP / proxy: route through Cloudflare WARP (SOCKS5 on 127.0.0.1:40000)
  // to get a Cloudflare IP instead of a datacenter IP. YouTube doesn't
  // block Cloudflare IPs — this clears all 403/bot-check errors.
  if (CONFIG.YTDLP_PROXY) {
    args.push('--proxy', CONFIG.YTDLP_PROXY);
  }
  // Cookies bypass YouTube's bot-check on datacenter IPs (PO tokens alone
  // don't help when YouTube requires login for the IP).
  if (CONFIG.YTDLP_COOKIES && existsSync(CONFIG.YTDLP_COOKIES)) {
    args.push('--cookies', CONFIG.YTDLP_COOKIES);
  }
  args.push(url);

  return new Promise((resolve) => {
    const proc = spawn(CONFIG.YTDLP_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let s = '', e = '';
    proc.stdout.on('data', (d) => { s += d; });
    proc.stderr.on('data', (d) => { e += d; });
    proc.on('error', (err) => resolve({ stdout: '', stderr: err.message, code: -1 }));
    const timer = setTimeout(() => { proc.kill(); resolve({ stdout: '', stderr: 'yt-dlp timeout', code: -1 }); }, CONFIG.YTDLP_TIMEOUT);
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: s, stderr: e, code });
    });
  });
}

// Extract streaming URLs from the YouTube embed page (youtube.com/embed/:key).
// This is a completely different path from yt-dlp: the embed page is
// designed for embedding on ANY website — including datacenter-hosted ones.
// Its streaming URLs may not be IP-bound like the watch page / yt-dlp URLs.
// Returns { formats, client: 'embed' } or null if the page is bot-checked
// or the URLs don't work.
async function embedExtract(key) {
  const url = `https://www.youtube.com/embed/${key}`;
  const browserUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': browserUA, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const html = await res.text();

    // Extract ytInitialPlayerResponse JSON from the HTML.
    // Use brace-counting to find the full JSON object (it can be large
    // and contain nested objects with } characters).
    const startIdx = html.indexOf('ytInitialPlayerResponse');
    if (startIdx === -1) return null;
    const eqIdx = html.indexOf('=', startIdx);
    if (eqIdx === -1) return null;
    let i = html.indexOf('{', eqIdx);
    if (i === -1) return null;
    let depth = 0, inStr = false, escape = false;
    let endIdx = -1;
    for (; i < html.length; i++) {
      const c = html[i];
      if (escape) { escape = false; continue; }
      if (c === '\\') { escape = true; continue; }
      if (c === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { endIdx = i; break; } }
    }
    if (endIdx === -1) return null;
    const jsonStr = html.slice(i, endIdx + 1);
    let data;
    try { data = JSON.parse(jsonStr); } catch { return null; }

    // Check playability — if blocked, streamingData will be empty or absent.
    const ps = data.playabilityStatus;
    if (ps && ps.status && ps.status !== 'OK') {
      console.error(`[embed] ${key}: playabilityStatus=${ps.status} — ${ps.reason || ''}`);
      return null;
    }

    const streamingData = data.streamingData;
    if (!streamingData) return null;

    const formats = [...(streamingData.adaptiveFormats || []), ...(streamingData.formats || [])]
      .filter((f) => f.url && f.mimeType && f.mimeType.startsWith('video'));

    if (formats.length === 0) {
      console.error(`[embed] ${key}: no streaming URLs in embed page`);
      return null;
    }

    // Test the first format URL — does it actually return video data?
    const testUrl = formats[0].url;
    const testRes = await fetch(testUrl, {
      headers: { 'User-Agent': browserUA, 'Range': 'bytes=0-4095' },
      signal: AbortSignal.timeout(10000),
    });
    const testBuf = Buffer.from(await testRes.arrayBuffer());
    console.error(`[embed] ${key}: ${formats.length} format(s), test status=${testRes.status}, bytes=${testBuf.length}`);
    if ((testRes.status === 206 || testRes.status === 200) && testBuf.length > 100) {
      return { formats, client: 'embed' };
    }
    return null;
  } catch (e) {
    console.error(`[embed] ${key}: error: ${e.message}`);
    return null;
  }
}

// Download a YouTube video to a temp file using yt-dlp. yt-dlp uses curl_cffi
// with --impersonate chrome, which has a real Chrome TLS fingerprint — this
// is what allows it to download from YouTube on datacenter IPs where Node.js
// fetch (with its detectable TLS fingerprint) gets 206 with an empty body.
const DOWNLOAD_CACHE = new Map(); // key -> { path, size, ts, lastAccess }
// Files are deleted after serving to prevent disk space accumulation.
// A periodic sweep cleans up any stale entries (e.g. crashed mid-stream).
const DOWNLOAD_TTL = 5 * 60 * 1000; // 5 min — delete after last access

const DOWNLOAD_DIR = path.join(CONFIG.DEPS_DIR, 'downloads');
async function ytdlDownload(key) {
  const cacheKey = `dl:${key}`;
  const cached = DOWNLOAD_CACHE.get(cacheKey);
  if (cached && existsSync(cached.path)) {
    const stat = statSync(cached.path);
    if (stat.size === cached.size) return cached;
  }
  if (!existsSync(DOWNLOAD_DIR)) mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const outPath = path.join(DOWNLOAD_DIR, `${key}.mp4`);
  const url = `https://www.youtube.com/watch?v=${key}`;
  const args = ['--no-playlist', '--no-warnings', '--no-cache', '--no-part',
    // TLS fingerprinting: makes requests look like real Chrome, bypassing
    // YouTube's TLS-level bot detection. This is the KEY flag — without it,
    // ALL player clients hit "Sign in to confirm you're not a bot" on
    // datacenter/Cloudflare IPs. With it, adaptive clients bypass the gate.
    '--impersonate', 'chrome',
    '--sleep-requests', '1',
    '--retries', '3',
    '--fragment-retries', '3',
    // Hard socket/download timeouts so yt-dlp can't hang forever on a stalled
    // SOCKS5 connection through WARP. These bound the per-request time.
    '--socket-timeout', '20',
    // ffmpeg for merging adaptive formats. Let yt-dlp pick default formats
    // (best video + best audio + merge) — explicit -f selectors like
    // bestvideo+bestaudio cause "Requested format is not available" with
    // tv_downgraded/android_vr/mweb clients.
    '--ffmpeg-location', CONFIG.FFMPEG_PATH,
    '--merge-output-format', 'mp4',
    '-o', outPath,
  ];
  const pluginDir = path.join(CONFIG.DEPS_DIR, 'plugins');
  if (existsSync(pluginDir)) {
    args.push('--plugin-dirs', pluginDir);
  }
  // POT provider: bgutil-pot sidecar URL for PO-token generation.
  // Must match runYtDlp() — without this, yt-dlp can't get PO tokens
  // and YouTube blocks extraction on datacenter IPs even through WARP.
  if (CONFIG.POT_PROVIDER_URL) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${CONFIG.POT_PROVIDER_URL}`);
  }
  // WARP / proxy: route through Cloudflare WARP (SOCKS5) to get a
  // Cloudflare IP. YouTube doesn't block Cloudflare IPs. The download
  // MUST use the same proxy that extraction used — URLs are IP-bound.
  // socks5:// (not socks5h://) — IPv4 exits work better per GitHub research.
  if (CONFIG.YTDLP_PROXY) {
    args.push('--proxy', CONFIG.YTDLP_PROXY);
  }
  args.push(url);
  // Player clients: YouTube's "Sign in to confirm you're not a bot" is an
  // IP-reputation gate that fires before PO-tokens are even generated. The
  // "web" and "default" clients are the most likely to trigger it on
  // datacenter/Cloudflare IPs. tv_downgraded, android_vr, and mweb use
  // different API endpoints that bypass the bot gate without PO tokens.
  // web_embedded is the most reliable anonymous fallback per yt-dlp docs.
  // "web" is kept last as a PO-token-based fallback.
  const clients = ['tv_downgraded', 'android_vr', 'mweb', 'web_embedded', 'web'];
  let lastErr = '';
  for (const client of clients) {
    if (client !== 'default') {
      args.push('--extractor-args', `youtube:player_client=${client}`);
    }
    console.error(`[dl] downloading ${key} via ${client}...`);
    const r = await new Promise((resolve) => {
      const proc = spawn(CONFIG.YTDLP_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let e = '';
      proc.stderr.on('data', (d) => { e += d; });
      proc.on('error', (err) => resolve({ stderr: err.message, code: -1 }));
      const timer = setTimeout(() => { proc.kill(); resolve({ stderr: 'download timeout', code: -1 }); }, CONFIG.YTDLP_TIMEOUT);
      proc.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stderr: e, code });
      });
    });
    // Remove the extractor-args we added so the next client doesn't get them twice.
    if (client !== 'default') {
      args.splice(args.indexOf('--extractor-args'), 2);
    }
    if (r.code === 0 && existsSync(outPath)) {
      const stat = statSync(outPath);
      if (stat.size > 0) {
        const entry = { path: outPath, size: stat.size, ts: Date.now(), lastAccess: Date.now() };
        DOWNLOAD_CACHE.set(cacheKey, entry);
        console.error(`[dl] ${key} downloaded: ${stat.size}B via ${client}`);
        return entry;
      }
    }
    console.error(`[dl] ${key} via ${client} failed (code ${r.code}): ${r.stderr.slice(0, 300)}`);
    lastErr = r.stderr.slice(0, 300);
  }
  return { error: lastErr || 'download failed for all clients' };
}

// Delete a downloaded MP4 file and remove it from cache.
function cleanupDownload(key) {
  const cacheKey = `dl:${key}`;
  const entry = DOWNLOAD_CACHE.get(cacheKey);
  if (entry && entry.path) {
    try {
      if (existsSync(entry.path)) {
        unlinkSync(entry.path);
        console.error(`[cleanup] deleted ${entry.path} (${entry.size}B)`);
      }
    } catch (e) {
      console.error(`[cleanup] failed to delete ${entry.path}: ${e.message}`);
    }
    DOWNLOAD_CACHE.delete(cacheKey);
  }
}

// Periodic sweep: delete files not accessed within DOWNLOAD_TTL.
// Prevents accumulation if a stream is interrupted or crashes.
function sweepDownloads() {
  const now = Date.now();
  for (const [cacheKey, entry] of DOWNLOAD_CACHE) {
    if (now - (entry.lastAccess || entry.ts) > DOWNLOAD_TTL) {
      cleanupDownload(cacheKey.replace('dl:', ''));
    }
  }
}
// Run sweep every 5 minutes.
setInterval(sweepDownloads, 5 * 60 * 1000).unref();

async function ytdlExtract(key) {
  const cacheKey = `ytdl:${key}`;
  const cached = YT_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  // Try each player client in the ladder. The first one that returns
  // playable formats AND whose segment URLs actually work (200/206) wins.
  // Some clients extract format URLs that 403 at the segment level — the
  // format URLs are signed for that client but need more than just a UA.
  let lastError = '';
  for (const client of YT_CLIENT_LADDER) {
    const t0 = Date.now();
    const { stdout, stderr, code } = await runYtDlp(key, client);
    const elapsed = Date.now() - t0;
    // With -J, yt-dlp can exit non-zero (e.g. "Requested format is not
    // available") but still write valid JSON to stdout. Parse stdout
    // regardless of exit code — only skip if stdout is empty/unparseable.
    if (!stdout) {
      lastError = `yt-dlp (${client}) exited ${code}: ${stderr.slice(0, 300)}`;
      console.error(`[ytdl] ${client}: NO OUTPUT (code ${code}, ${elapsed}ms) — ${stderr.slice(0, 200)}`);
      continue;
    }
    try {
      const data = JSON.parse(stdout);
      // Filter to direct media URLs only — exclude HLS playlists (M3U8).
      // dash.js cannot play HLS; it needs direct fMP4/webm segment URLs.
      const formats = (data.formats || []).filter((f) => {
        if (!f || !f.url) return false;
        if (f.ext === 'm3u8') return false;
        if (f.url.includes('hls_playlist')) return false;
        return true;
      });
      console.error(`[ytdl] ${client}: extracted ${formats.length} format(s) (${elapsed}ms, code ${code})`);
      if (formats.length > 0) {
        // Validate: fetch a small range from the first format URL to confirm
        // segments actually work for this client. Some clients return format
        // URLs that 403 at the segment level despite extracting successfully.
        const probeUrl = formats[0].url;
        const probeUA = YT_CLIENT_UA[client] || UA;
        let probeOk = false;
        let probeStatus = 0;
        try {
          const probeRes = await fetch(probeUrl, {
            headers: { 'User-Agent': probeUA, Range: 'bytes=0-1023' },
            signal: AbortSignal.timeout(10000),
          });
          probeStatus = probeRes.status;
          probeOk = probeRes.ok || probeRes.status === 206;
        } catch (e) {
          probeStatus = 0;
          probeOk = false;
        }
        console.error(`[ytdl] ${client}: probe status=${probeStatus}, ok=${probeOk}`);
        if (probeOk) {
          const out = { formats, error: null, client };
          YT_CACHE.set(cacheKey, out);
          return out;
        }
        lastError = `yt-dlp (${client}) format URLs ${probeStatus} at segment level`;
      } else {
        lastError = `yt-dlp (${client}) returned no playable formats`;
        console.error(`[ytdl] ${client}: no playable formats (raw format count: ${(data.formats || []).length})`);
      }
    } catch (e) {
      lastError = `yt-dlp (${client}) JSON parse error: ${e.message}`;
      console.error(`[ytdl] ${client}: JSON parse error: ${e.message}`);
    }
  }

  const out = { formats: [], error: lastError || 'yt-dlp failed for all player clients' };
  YT_CACHE.set(cacheKey, out);
  console.error(`[ytdl] ALL CLIENTS FAILED for ${key}: ${lastError}`);
  return out;
}

// Find the byte length of the fMP4 init segment (everything before the first
// `moof` box) by probing the start of the stream.
// Also caches the full fetched buffer so the segment proxy can serve from
// cache instead of re-fetching — the URL is time/IP-bound and only valid
// in the instant after extraction. By the time the proxy tries to fetch,
// YouTube returns 403.
const SEGMENT_CACHE = new Map(); // url -> Buffer (1MB from probe)
async function probeInitLen(url) {
  const ck = `init:${url}`;
  const cachedLen = YT_CACHE.get(ck);
  if (cachedLen !== undefined) return cachedLen;
  let len = 1024; // fallback
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Range: 'bytes=0-1048575' },
      signal: AbortSignal.timeout(10000),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    // Cache the full buffer for the segment proxy to serve.
    SEGMENT_CACHE.set(url, buf);
    console.error(`[probe] cached ${buf.length}B for ${url.slice(0, 80)}...`);
    const idx = buf.indexOf('moof');
    if (idx > 0) len = idx;
  } catch {
    // keep fallback
  }
  YT_CACHE.set(ck, len);
  return len;
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Build a DASH MPD manifest from yt-dlp adaptive formats, rewriting every
// segment URL to route through this server's segment proxy.
async function buildDashMpd(proxyBase, formats, client) {
  const clientUA = YT_CLIENT_UA[client] || UA;
  // Encode the client UA so the segment proxy can send the matching User-Agent.
  // Format URLs are signed for the extracting client's UA — wrong UA = 403.
  // VIP format URLs (fvip) also need Origin/Referer — without them, 403.
  const uaParam = `&ua=${encodeURIComponent(clientUA)}`;
  const origin = YT_CLIENT_ORIGIN[client] || '';
  const referer = YT_CLIENT_REFERER[client] || '';
  const extraParams = (origin ? `&origin=${encodeURIComponent(origin)}` : '')
    + (referer ? `&referer=${encodeURIComponent(referer)}` : '');
  const paramSuffix = uaParam + extraParams;
  // yt-dlp formats: video-only has vcodec !== 'none'; audio-only has acodec
  // !== 'none' and vcodec === 'none'.
  const videos = formats
    .filter((f) => f.vcodec && f.vcodec !== 'none' && f.url)
    .sort((a, b) => (b.vbr || b.bitrate || 0) - (a.vbr || a.bitrate || 0))
    .slice(0, 6);
  const audios = formats
    .filter((f) => f.acodec && f.acodec !== 'none' && (f.vcodec === 'none' || !f.vcodec) && f.url)
    .sort((a, b) => (b.abr || b.bitrate || 0) - (a.abr || a.bitrate || 0))
    .slice(0, 2);

  const probed = await Promise.all(
    [...videos, ...audios].map((f) => probeInitLen(f.url).then((len) => ({ f, len }))),
  );

  const vReps = probed
    .filter((p) => p.f.vcodec && p.f.vcodec !== 'none')
    .map((p) => {
      const f = p.f;
      const url = `${proxyBase}?u=${encodeURIComponent(f.url)}${paramSuffix}`;
      return `      <Representation id="${f.itag}" bandwidth="${f.vbr || f.bitrate || 1000000}" width="${f.width || 0}" height="${f.height || 0}" codecs="${escapeXml(f.vcodec || '')}">\n        <BaseURL>${escapeXml(url)}</BaseURL>\n        <SegmentBase><Initialization range="0-${p.len}"/></SegmentBase>\n      </Representation>`;
    }).join('\n');

  const aReps = probed
    .filter((p) => p.f.acodec && p.f.acodec !== 'none')
    .map((p) => {
      const f = p.f;
      const url = `${proxyBase}?u=${encodeURIComponent(f.url)}${paramSuffix}`;
      return `      <Representation id="${f.itag}" bandwidth="${f.abr || f.bitrate || 100000}" codecs="${escapeXml(f.acodec || '')}">\n        <BaseURL>${escapeXml(url)}</BaseURL>\n        <SegmentBase><Initialization range="0-${p.len}"/></SegmentBase>\n      </Representation>`;
    }).join('\n');

  if (!vReps && !aReps) return { manifest: null, error: 'no playable formats' };
  return {
    manifest: `<?xml version="1.0"?>\n<!-- client: ${escapeXml(client || 'default')} -->\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static">\n  <Period>\n    <AdaptationSet mimeType="video/mp4">\n${vReps}\n    </AdaptationSet>\n    <AdaptationSet mimeType="audio/mp4">\n${aReps}\n    </AdaptationSet>\n  </Period>\n</MPD>`,
    error: null,
  };
}

// Serve a DASH manifest for a YouTube video key.
async function handleManifest(req, res, u, key) {
  const proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  const proxyBase = `${proto}://${req.headers.host}/y`;
  const extracted = await ytdlExtract(key);
  if (extracted.error || !extracted.formats.length) {
    return send(res, 502, { error: extracted.error || 'no stream available', key });
  }
  const { manifest, error } = await buildDashMpd(proxyBase, extracted.formats, extracted.client);
  if (error) return send(res, 502, { error, key });
  send(res, 200, manifest, 'application/dash+xml');
}

// SSRF-guarded segment proxy for YouTube/Google hosts. Forwards Range headers
// so the browser can do byte-range segment requests.
//
// KEY: YouTube format URLs are time/IP-bound — they're only valid in the
// instant after yt-dlp extraction. The probe (probeInitLen) fetches the URL
// during MPD generation and gets 206, but by the time the proxy tries to
// re-fetch (seconds later), YouTube returns 403. So the proxy serves from
// the SEGMENT_CACHE (populated by the probe) when available, and only
// falls back to a live fetch for URLs not in cache.
async function handleSegment(req, res, u) {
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
  if (!YT_HOST_RE.test(t.hostname.toLowerCase())) return send(res, 403, { error: 'blocked host' });

  // Parse the client's requested range.
  const clientRange = req.headers.range;
  let start = 0, end = -1;
  if (clientRange) {
    const m = /bytes=(\d+)-(\d*)/.exec(clientRange);
    if (m) {
      start = parseInt(m[1], 10);
      end = m[2] ? parseInt(m[2], 10) : -1;
    }
  }

  // Slice a buffer to the client's requested range, returning the right
  // status code and Content-Range header.
  function sliceBuf(buf, totalLen) {
    let outBuf = buf;
    let status = 200;
    let range = null;
    if (clientRange && start > 0) {
      if (start >= buf.length) return null; // 416
      const sliceEnd = end > 0 && end < buf.length ? end : buf.length - 1;
      outBuf = buf.slice(start, sliceEnd + 1);
      status = 206;
      range = `bytes ${start}-${sliceEnd}/${totalLen}`;
    } else if (clientRange) {
      const sliceEnd = end > 0 && end < buf.length ? end : buf.length - 1;
      outBuf = buf.slice(0, sliceEnd + 1);
      status = 206;
      range = `bytes 0-${sliceEnd}/${totalLen}`;
    }
    return { outBuf, status, range };
  }

  function sendBuf(buf, totalLen) {
    const sliced = sliceBuf(buf, totalLen);
    if (!sliced) return send(res, 416, { error: 'range not satisfiable' });
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
      'Content-Length': String(sliced.outBuf.length),
    };
    if (sliced.range) headers['Content-Range'] = sliced.range;
    res.writeHead(sliced.status, headers);
    res.write(sliced.outBuf);
    res.end();
  }

  try {
    // 1. Serve from cache (populated by probe during MPD generation).
    const cached = SEGMENT_CACHE.get(target);
    console.error(`[seg] cache check: target=${target.slice(0, 80)}... cached=${cached ? cached.length + 'B' : 'MISS'} cacheSize=${SEGMENT_CACHE.size}`);
    if (cached) {
      return sendBuf(cached, cached.length);
    }

    // 2. Fallback: live fetch. May fail with 403 if URL is stale.
    const h = { 'User-Agent': UA, Range: 'bytes=0-1048575' };
    const sub = await fetch(t, { signal: AbortSignal.timeout(30000), headers: h });
    if (!sub.ok && sub.status !== 206) return send(res, 502, { error: `upstream HTTP ${sub.status}` });
    const fullBuf = Buffer.from(await sub.arrayBuffer());
    // Cache it for future requests.
    SEGMENT_CACHE.set(target, fullBuf);
    return sendBuf(fullBuf, fullBuf.length);
  } catch (e) {
    return send(res, 502, { error: `proxy failed: ${e.message}` });
  }
}

// Download a YouTube video using streaming URLs from the embed page.
// If embed URLs aren't IP-bound (unlike yt-dlp's VIP URLs), Node.js fetch
// can download them directly. Uses Range requests in 1MB chunks to avoid
// loading the whole video into memory.
async function embedDownload(key) {
  const embed = await embedExtract(key);
  if (!embed) return { error: 'embed extraction failed' };
  const formats = embed.formats;
  const outPath = path.join(DOWNLOAD_DIR, `${key}.mp4`);
  if (!existsSync(DOWNLOAD_DIR)) mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const browserUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  // Pick the best format. Prefer progressive (video+audio in one file).
  const progressive = formats.filter((f) => f.mimeType && f.mimeType.includes('video') && f.mimeType.includes('audio'));
  const videoOnly = formats.filter((f) => f.mimeType && f.mimeType.includes('video'));
  const best = progressive[0] || videoOnly[0] || formats[0];
  if (!best || !best.url) return { error: 'no downloadable format' };

  console.error(`[embed-dl] ${key}: downloading via embed (${best.itag || 'unknown'})`);

  try {
    // Get total size from Content-Range header.
    const headRes = await fetch(best.url, {
      headers: { 'User-Agent': browserUA, 'Range': 'bytes=0-0' },
      signal: AbortSignal.timeout(10000),
    });
    if (headRes.status !== 206 && headRes.status !== 200) {
      return { error: `embed download HTTP ${headRes.status}` };
    }
    const cr = headRes.headers.get('content-range');
    const cl = headRes.headers.get('content-length');
    let totalSize = 0;
    if (cr) {
      const m = /\/(\d+)$/.exec(cr);
      if (m) totalSize = parseInt(m[1], 10);
    } else if (cl) {
      totalSize = parseInt(cl, 10);
    }
    if (!totalSize) totalSize = 50 * 1024 * 1024;

    console.error(`[embed-dl] ${key}: total size ~${totalSize}B`);

    // Download in 1MB chunks using Range requests.
    const ws = createWriteStream(outPath);
    const chunkSize = 1048576;
    let downloaded = 0;
    const t0 = Date.now();
    while (downloaded < totalSize) {
      const end = Math.min(downloaded + chunkSize - 1, totalSize - 1);
      const chunkRes = await fetch(best.url, {
        headers: { 'User-Agent': browserUA, 'Range': `bytes=${downloaded}-${end}` },
        signal: AbortSignal.timeout(30000),
      });
      if (chunkRes.status !== 206 && chunkRes.status !== 200) {
        ws.destroy();
        return { error: `embed chunk HTTP ${chunkRes.status} at byte ${downloaded}` };
      }
      const buf = Buffer.from(await chunkRes.arrayBuffer());
      ws.write(buf);
      downloaded += buf.length;
      if (Date.now() - t0 > 120000) { ws.destroy(); return { error: 'embed download timeout' }; }
    }
    await new Promise((resolve, reject) => { ws.end(resolve); ws.on('error', reject); });

    const stat = statSync(outPath);
    if (stat.size < 1000) return { error: 'embed download too small' };
    const entry = { path: outPath, size: stat.size, ts: Date.now() };
    DOWNLOAD_CACHE.set(`dl:${key}`, entry);
    console.error(`[embed-dl] ${key}: downloaded ${stat.size}B`);
    return entry;
  } catch (e) {
    return { error: `embed download failed: ${e.message}` };
  }
}

// Fetch a direct stream URL from Piped API. Piped runs YouTube extraction
// on its own servers (not your IP), so the YouTube bot-gate never sees your
// server's IP. Returns { url, title } on success, or { error } on failure.
async function pipedStream(key) {
  for (const instance of CONFIG.PIPED_INSTANCES) {
    const apiUrl = `${instance}/streams/${key}`;
    const res = await new Promise((resolve) => {
      const req = https.get(apiUrl, {
        timeout: CONFIG.PIPED_TIMEOUT,
        headers: { 'Accept': 'application/json' },
      }, (resp) => {
        let body = '';
        resp.on('data', (chunk) => { body += chunk; });
        resp.on('end', () => resolve({ status: resp.statusCode, body }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
      req.on('error', (e) => resolve({ status: 0, body: e.message }));
    });
    if (res.status !== 200) {
      console.error(`[piped] ${instance} -> status ${res.status}, trying next`);
      continue;
    }
    let data;
    try { data = JSON.parse(res.body); } catch { continue; }
    // Pick best video stream: prefer MP4, highest quality
    const streams = (data.videoStreams || []).filter(s => s.url && s.mimeType && s.mimeType.includes('video/mp4'));
    if (streams.length === 0) {
      console.error(`[piped] ${instance} -> no MP4 video streams, trying next`);
      continue;
    }
    streams.sort((a, b) => (b.height || 0) - (a.height || 0));
    const best = streams[0];
    console.error(`[piped] ${instance} -> stream ${best.height || '?'}p (${best.url.slice(0, 60)}...)`);
    return { url: best.url, title: data.title || key, instance };
  }
  return { error: 'all piped instances failed' };
}

// Fetch a direct stream URL from Invidious API. Similar to Piped but uses
// /api/v1/videos/{id}?local=true which proxies streams through the instance.
// Returns { url, title } on success, or { error } on failure.
async function invidiousStream(key) {
  for (const instance of CONFIG.INVIDIOUS_INSTANCES) {
    const apiUrl = `${instance}/api/v1/videos/${key}?local=true`;
    const res = await new Promise((resolve) => {
      const req = https.get(apiUrl, {
        timeout: CONFIG.PIPED_TIMEOUT,
        headers: { 'Accept': 'application/json' },
      }, (resp) => {
        let body = '';
        resp.on('data', (chunk) => { body += chunk; });
        resp.on('end', () => resolve({ status: resp.statusCode, body }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
      req.on('error', (e) => resolve({ status: 0, body: e.message }));
    });
    if (res.status !== 200) {
      console.error(`[invidious] ${instance} -> status ${res.status}, trying next`);
      continue;
    }
    let data;
    try { data = JSON.parse(res.body); } catch { continue; }
    const formats = (data.adaptiveFormats || []).filter(f =>
      f.url && f.mimeType && (f.mimeType.includes('video/mp4') || f.mimeType.includes('video/webm'))
    );
    if (formats.length === 0) {
      console.error(`[invidious] ${instance} -> no video formats, trying next`);
      continue;
    }
    formats.sort((a, b) => {
      const aMp4 = a.mimeType.includes('mp4') ? 1 : 0;
      const bMp4 = b.mimeType.includes('mp4') ? 1 : 0;
      if (aMp4 !== bMp4) return bMp4 - aMp4;
      return (b.height || 0) - (a.height || 0);
    });
    const best = formats[0];
    console.error(`[invidious] ${instance} -> stream ${best.height || '?'}p (${best.mimeType})`);
    return { url: best.url, title: data.title || key, instance };
  }
  return { error: 'all invidious instances failed' };
}

// Stream a remote URL to the client with HTTP Range support. Used for Piped
// proxied streams (the URL is on Piped's CDN, not YouTube directly).
function streamRemoteUrl(remoteUrl, req, res, key) {
  return new Promise((resolve) => {
    let fileSize = 0;
    const headUrl = new URL(remoteUrl);
    const headReq = https.request({
      hostname: headUrl.hostname,
      path: headUrl.pathname + headUrl.search,
      method: 'HEAD',
      headers: { 'Accept': '*/*' },
    }, (headRes) => {
      fileSize = parseInt(headRes.headers['content-length'] || '0', 10);
      headRes.destroy();
      resolve(streamRemoteGet(remoteUrl, req, res, key, fileSize));
    });
    headReq.on('error', () => resolve(streamRemoteGet(remoteUrl, req, res, key, 0)));
    headReq.end();
  });
}

function streamRemoteGet(remoteUrl, req, res, key, fileSize) {
  const url = new URL(remoteUrl);
  const clientRange = req.headers.range;
  const headers = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=3600',
  };
  if (fileSize > 0) headers['Content-Length'] = String(fileSize);

  if (clientRange && fileSize > 0) {
    const m = /bytes=(\d+)-(\d*)/.exec(clientRange);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? parseInt(m[2], 10) : fileSize - 1;
      if (start >= fileSize) {
        headers['Content-Range'] = `bytes */${fileSize}`;
        res.writeHead(416, headers);
        res.end();
        return;
      }
      const sliceEnd = Math.min(end, fileSize - 1);
      headers['Content-Range'] = `bytes ${start}-${sliceEnd}/${fileSize}`;
      headers['Content-Length'] = String(sliceEnd - start + 1);
      res.writeHead(206, headers);
      const upstream = https.request({
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'GET',
        headers: { 'Range': `bytes=${start}-${sliceEnd}` },
      }, (upRes) => {
        upRes.pipe(res);
      });
      upstream.on('error', () => { try { res.end(); } catch {} });
      upstream.end();
      return;
    }
  }

  res.writeHead(200, headers);
  const upstream = https.request({
    hostname: url.hostname,
    path: url.pathname + url.search,
    method: 'GET',
    headers: { 'Accept': '*/*' },
  }, (upRes) => {
    upRes.pipe(res);
  });
  upstream.on('error', () => { try { res.end(); } catch {} });
  upstream.end();
}

// Serve a downloaded MP4 file with HTTP range support. The server tries
// embed-page extraction first (URLs may not be IP-bound), then falls back
// to yt-dlp download. The browser's <video> tag handles range requests
// natively, so no DASH/segment proxy is needed.
async function handleStream(req, res, u, key) {
  // SSRF guard: only allow valid video key characters.
  if (!/^[\w-]{6,20}$/.test(key)) return send(res, 400, { error: 'invalid key' });

  // If WARP is enabled but wireproxy isn't ready yet, wait for it.
  // Prevents "curl: (7) Failed to connect to proxy" when a request arrives
  // before ensureWarp() has finished starting wireproxy.
  if (CONFIG.WARP_ENABLED && !WARP_STARTED && CONFIG.YTDLP_PROXY) {
    console.log(`[stream] wireproxy not ready — waiting up to 60s for WARP proxy...`);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (WARP_STARTED) {
        console.log(`[stream] wireproxy ready after ${i + 1}s`);
        break;
      }
      if (i % 10 === 9) console.log(`[stream] still waiting for wireproxy... (${i + 1}s)`);
    }
    if (!WARP_STARTED) {
      console.warn(`[stream] wireproxy still not ready after 60s — trying direct download`);
    }
  }

  try {
    // 1. Try Piped API first - the YouTube extraction happens on Piped's
    //    servers, not ours. This bypasses YouTube's IP-based bot-gate
    //    entirely, regardless of our server's IP reputation.
    const piped = await pipedStream(key);
    if (piped.url) {
      console.error(`[stream] Piped stream ready for ${key} - streaming from ${piped.instance}`);
      return await streamRemoteUrl(piped.url, req, res, key);
    }
    console.error(`[stream] Piped failed for ${key}: ${piped.error} - trying Invidious`);

    // 2. Try Invidious API - similar concept, different instances.
    const invidious = await invidiousStream(key);
    if (invidious.url) {
      console.error(`[stream] Invidious stream ready for ${key} - streaming from ${invidious.instance}`);
      return await streamRemoteUrl(invidious.url, req, res, key);
    }
    console.error(`[stream] Invidious failed for ${key}: ${invidious.error} - falling back to embed/yt-dlp`);

    // 3. Try embed-page extraction + download (URLs may not be IP-bound).
    //    Skip when WARP proxy is active - embedDownload fetches YouTube
    //    directly without the proxy and hangs forever on datacenter IPs.
    let result;
    if (CONFIG.WARP_ENABLED && WARP_STARTED) {
      console.error(`[stream] WARP active - skipping embed path, using yt-dlp directly`);
      result = await ytdlDownload(key);
    } else {
      result = await embedDownload(key);
      if (result.error) {
        console.error(`[stream] embed download failed for ${key}: ${result.error}`);
        // 4. Fall back to yt-dlp download.
        result = await ytdlDownload(key);
      }
    }
    if (result.error) return send(res, 502, { error: result.error, key });
    const filePath = result.path;
    if (!existsSync(filePath)) return send(res, 404, { error: 'file not found', key });

    const stat = statSync(filePath);
    const fileSize = stat.size;
    const clientRange = req.headers.range;

    const headers = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    };

    // Update lastAccess so the sweep doesn't delete a file being played.
    const cacheKey = `dl:${key}`;
    const cacheEntry = DOWNLOAD_CACHE.get(cacheKey);
    if (cacheEntry) cacheEntry.lastAccess = Date.now();

    if (clientRange) {
      const m = /bytes=(\d+)-(\d*)/.exec(clientRange);
      if (m) {
        const start = parseInt(m[1], 10);
        const end = m[2] ? parseInt(m[2], 10) : fileSize - 1;
        if (start >= fileSize) {
          headers['Content-Range'] = `bytes */${fileSize}`;
          return send(res, 416, { error: 'range not satisfiable' }, headers);
        }
        const sliceEnd = Math.min(end, fileSize - 1);
        headers['Content-Range'] = `bytes ${start}-${sliceEnd}/${fileSize}`;
        headers['Content-Length'] = String(sliceEnd - start + 1);
        res.writeHead(206, headers);
        const fd = openSync(filePath, 'r');
        const buf = Buffer.allocUnsafe(sliceEnd - start + 1);
        readSync(fd, buf, 0, buf.length, start);
        closeSync(fd);
        res.write(buf);
        res.end();
        // If this was the start of the file (bytes=0-), delete after serve
        // to free disk space. The player will re-download if needed.
        if (start === 0) {
          setTimeout(() => cleanupDownload(key), 2000);
        }
        return;
      }
    }

    // No range — serve the whole file, then delete.
    headers['Content-Length'] = String(fileSize);
    res.writeHead(200, headers);
    const fd = openSync(filePath, 'r');
    const stream = createReadStream(filePath, { fd, start: 0, end: fileSize - 1 });
    stream.on('error', () => { try { res.end(); } catch {} });
    stream.pipe(res);
    // Delete the file after the stream ends to prevent disk accumulation.
    stream.on('end', () => setTimeout(() => cleanupDownload(key), 2000));
    stream.on('close', () => setTimeout(() => cleanupDownload(key), 2000));
  } catch (e) {
    return send(res, 500, { error: `stream failed: ${e.message}`, key });
  }
}

// ---- Mute state (host site controls via POST) ----
const MUTE_STATE = new Map(); // key -> { muted, at }
function setMute(key, muted) {
  MUTE_STATE.set(key, { muted, at: Date.now() });
}
async function handleMute(req, res, u, muted) {
  const key = u.searchParams.get('key') || u.searchParams.get('id');
  if (!key) return send(res, 400, { error: 'missing ?key=' });
  setMute(key, muted);
  return send(res, 200, { ok: true, key, muted });
}
async function handleState(req, res, u) {
  const key = u.searchParams.get('key');
  if (!key) return send(res, 400, { error: 'missing ?key=' });
  const st = MUTE_STATE.get(key);
  return send(res, 200, { key, muted: st ? !!st.muted : true });
}

// ---- Trailers JSON + player page ----
function originBase(req) {
  const proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  return `${proto}://${req.headers.host}`;
}

async function collectTrailers(id, kindFilter) {
  const ids = await resolveTmdbIds(id, kindFilter);
  const all = [];
  const failed = [];
  for (const { tmdbId, kind } of ids) {
    const { trailers, error } = await fetchTrailers(tmdbId, kind);
    if (error) {
      failed.push({ tmdb_id: tmdbId, kind, error });
      continue;
    }
    all.push(...trailers);
  }
  return { all, failed };
}

async function handleTrailers(req, res, u, id, kindFilter) {
  try {
    const { all, failed } = await collectTrailers(id, kindFilter);
    if (!all.length) {
      return send(res, 404, { error: 'no trailers found', input_id: id, failed_upstreams: failed });
    }
    // Probe each YouTube trailer with yt-dlp and use the first one that
    // actually returns playable formats. Without this, an IP-blocked trailer
    // video causes /y/:key to 502 and the player shows a black screen.
    const playable = await findPlayableTrailer(all);
    if (!playable) {
      return send(res, 200, {
        input_id: id,
        kind_filter: kindFilter || 'all',
        count: all.length,
        best: null,
        stream_url: null,
        player_url: `${originBase(req)}/p/${id}${kindFilter === 'movie' ? '/m' : kindFilter === 'series' ? '/s' : ''}`,
        trailers: all,
        error: 'no playable trailer (all YouTube trailers IP-blocked or unavailable)',
        failed_upstreams: failed,
      });
    }
    const best = playable;
    const base = originBase(req);
    return send(res, 200, {
      input_id: id,
      kind: playable.kind,
      kind_filter: kindFilter || 'all',
      tmdb_id: playable.tmdb_id,
      count: all.length,
      best: { key: playable.key, site: playable.site, name: playable.name, type: playable.type, size: playable.size },
      stream_url: `${base}/y/${playable.key}`,
      player_url: `${base}/p/${id}${kindFilter === 'movie' ? '/m' : kindFilter === 'series' ? '/s' : ''}`,
      trailers: all,
      failed_upstreams: all.length ? [] : failed,
    });
  } catch (e) {
    return send(res, 500, { error: `trailer lookup failed: ${e.message}`, input_id: id });
  }
}

function playerHtml(key) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Trailer</title>
<style>html,body{margin:0;height:100%;background:#000;display:flex;align-items:center;justify-content:center}
video{max-width:100vw;max-height:100vh;width:auto;height:auto;background:#000}</style></head>
<body>
<video id="v" controls autoplay muted playsinline preload="auto"
  src="/stream/${key}"></video>
<script>
  var KEY = ${JSON.stringify(key)};
  var video = document.getElementById('v');
  // Mute control: the host site toggles mute via POST /mute or POST /unmute.
  // We poll /state and apply the muted state to the raw video element.
  // Start muted so autoplay is allowed. Re-apply every second.
  function applyMute() {
    fetch('/state?key=' + encodeURIComponent(KEY))
      .then(function(r){return r.json();})
      .then(function(d){
        video.muted = d.muted;
      })
      .catch(function(){});
  }
  applyMute();
  setInterval(applyMute, 1000);
</script></body></html>`;
}

async function handlePlayer(req, res, u, id, kindFilter) {
  try {
    const { all } = await collectTrailers(id, kindFilter);
    if (!all.length) return send(res, 404, { error: 'no trailer available', input_id: id });
    // Probe each YouTube trailer with yt-dlp and use the first one that
    // actually returns playable formats. Without this, an IP-blocked trailer
    // video causes /y/:key to 502 and the player shows a black screen.
    const yt = await findPlayableTrailer(all);
    if (!yt) {
      return send(res, 500, `<!doctype html><html><head><meta charset="utf-8"><title>Player Error</title></head>
<body style="font:14px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px">
<h1>Player Error</h1>
<pre style="background:#fef2f2;color:#b91c1c;padding:14px;border-radius:8px;overflow:auto">No playable trailer found for /p/${escapeHtml(id)}. All YouTube trailers were IP-blocked or unavailable (yt-dlp bot-check).</pre>
<p>Input id: <code>${escapeHtml(id)}</code></p>
</body></html>`, 'text/html');
    }
    return send(res, 200, playerHtml(yt.key), 'text/html');
  } catch (e) {
    console.error(`[player] /p/${id} failed:`, e);
    // Return an HTML error page so the error is visible in browsers/tools.
    return send(res, 500, `<!doctype html><html><head><meta charset="utf-8"><title>Player Error</title></head>
<body style="font:14px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px">
<h1>Player Error</h1>
<pre style="background:#fef2f2;color:#b91c1c;padding:14px;border-radius:8px;overflow:auto">${escapeHtml(`player lookup failed for /p/${id}: ${e.stack || e.message}`)}</pre>
<p>Input id: <code>${escapeHtml(id)}</code></p>
</body></html>`, 'text/html');
  }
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

// Clean the merged list: keep only the top N subtitles per language,
// discarding the rest. Upstreams already rank their results (by rating /
// popularity), so we preserve that order and slice the best N per language.
// Returns { subtitles, rawCount } so the response can report what was kept vs found.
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
    // upstream order is already ranked -> keep the first `perLang`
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

  // If the id is already an IMDb id (tt...), use it directly — no TMDB call needed.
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
    subs = matched.length ? sortPreferred(matched, langs) : subs; // fallback: return all if none match
  }

  // Clean: keep only the top N subtitles per language, discard the rest.
  // ?raw=1 bypasses cleaning and returns everything unfiltered.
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
<p>Search subtitles by TMDB id or IMDb id. Results are normalized to
<code>{ id, url, lang, release, fileName, source }</code>.</p>
<h2>Endpoints</h2>
<pre>GET /m/:id                          movie subtitles  (TMDB id or tt... IMDb id)
GET /s/:id/:season/:episode         episode subtitles
GET /t/:id                          trailers list (movie + TV)
GET /t/m/:id                        trailers list (movie only)
GET /t/s/:id                        trailers list (series only)
GET /p/:id                          "just play" trailer player (adaptive, no controls)
GET /p/m/:id                        player page (movie only)
GET /p/s/:id                        player page (series only)
GET /y/:key                         DASH manifest for a YouTube video key</pre>
<h2>Mute control (from host site)</h2>
<pre>POST /mute?key=KEY                 mute a stream
POST /unmute?key=KEY                unmute a stream
GET  /state?key=KEY                 current mute state</pre>
<h2>Query params</h2>
<pre>?langs=en,es     filter/sort by languages (default: all languages)
?raw=1          return everything unfiltered (no cleaning, no lang filter)
?limit=20       cap the total number of results
?redirect=1    302 redirect to the best subtitle URL instead of JSON</pre>
<p>By default the response is <b>cleaned</b>: only the <b>top 5 subtitles per
language</b> are kept (upstreams rank by rating/popularity), everything else is
discarded. Response includes <code>raw_count</code> (found) and <code>count</code>
(kept after cleaning). Use <code>?raw=1</code> to get the full list.</p>
<h2>Helpers</h2>
<pre>GET /d?u=URL       generic SSRF-guarded subtitle proxy
GET /health        { "ok": true }</pre>
<h2>Example</h2>
<pre>curl "https://your-host/m/550?langs=en"
curl "https://your-host/t/550"      # trailers
curl "https://your-host/p/550"      # just-play player</pre>
<p>Configure via environment: <code>TMDB_API_KEY</code>, <code>UPSTREAM_BASE</code>,
<code>LANGS</code>, <code>PORT</code>.</p>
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
    if (p === '/health' || p === '/healthz') return send(res, 200, { ok: true, version: VERSION, node: process.version, uptime: process.uptime() });
    if (p === '/' || p === '/help' || p === '/index.html') return send(res, 200, landingHtml(), 'text/html');

    if (p === '/d' || p === '/download') return handleProxy(req, res, u);

    // ---- Trailers (movies + TV): JSON list, player page, DASH stream ----
    // /y?u=        SSRF-guarded YouTube/Google segment proxy
    // /y/:key     DASH manifest for a YouTube video key
    // /t/:id      trailers JSON (TMDB or IMDb id)
    // /p/:id      built-in "just play" player page
    // POST /mute|/unmute?key=...   host-site mute control
    // GET  /state?key=...          current mute state (player polls this)
    if (p === '/y' || p === '/y/') return handleSegment(req, res, u);
    let ym = p.match(/^\/y\/([\w-]+)\/?$/);
    if (ym) return handleManifest(req, res, u, ym[1]);

    // /stream/:key — serve a downloaded MP4 file with range support.
    // yt-dlp downloads the video (its curl_cffi + Chrome impersonation
    // bypasses YouTube's TLS-level bot detection), then we serve the file.
    let sm = p.match(/^\/stream\/([\w-]+)\/?$/);
    if (sm) return handleStream(req, res, u, sm[1]);

    let tm = p.match(/^\/t\/((?:tt\d+)|\d+)\/?$/);
    if (tm) return handleTrailers(req, res, u, tm[1], null);

    // /t/m/:id — force movie namespace; /t/s/:id — force series namespace
    let tmm = p.match(/^\/t\/m\/((?:tt\d+)|\d+)\/?$/);
    if (tmm) return handleTrailers(req, res, u, tmm[1], 'movie');
    let tsm = p.match(/^\/t\/s\/((?:tt\d+)|\d+)\/?$/);
    if (tsm) return handleTrailers(req, res, u, tsm[1], 'series');

    let pm = p.match(/^\/p\/((?:tt\d+)|\d+)\/?$/);
    if (pm) return handlePlayer(req, res, u, pm[1], null);

    let pmm = p.match(/^\/p\/m\/((?:tt\d+)|\d+)\/?$/);
    if (pmm) return handlePlayer(req, res, u, pmm[1], 'movie');
    let psm = p.match(/^\/p\/s\/((?:tt\d+)|\d+)\/?$/);
    if (psm) return handlePlayer(req, res, u, psm[1], 'series');

    if (p === '/mute' && req.method === 'POST') return handleMute(req, res, u, true);
    if (p === '/unmute' && req.method === 'POST') return handleMute(req, res, u, false);
    if (p === '/state') return handleState(req, res, u);

    // Accept both TMDB ids (digits) and IMDb ids (tt...).
    let m = p.match(/^\/m\/((?:tt\d+)|\d+)\/?$/);
    if (m) return handleMedia(req, res, u, 'movie', m[1]);

    m = p.match(/^\/s\/((?:tt\d+)|\d+)\/(\d+)\/(\d+)\/?$/);
    if (m) return handleMedia(req, res, u, 'series', m[1], Number(m[2]), Number(m[3]));

    return send(res, 404, {
      error: 'not found',
      usage: 'GET /m/:id  |  GET /s/:id/:season/:episode  |  GET /t/:id  |  GET /t/m/:id  |  GET /t/s/:id  |  GET /p/:id  |  GET /p/m/:id  |  GET /p/s/:id  |  GET /y/:key',
    });
  } catch (e) {
    console.error('request failed', e);
    return send(res, 500, { error: 'internal error' });
  }
});

// --------------------------------------------------------------------------
// Self-provisioning: yt-dlp + bgutil POT sidecar (Rust)
// --------------------------------------------------------------------------
// On first startup, downloads standalone binaries (no Python, no Docker, no
// npm) into ./deps and starts the bgutil-pot HTTP server as a child process.
//   - yt-dlp:  PyInstaller standalone binary (bundles Python)
//   - bgutil-pot: Rust single binary (no runtime deps)
//   - plugin:  bgutil-ytdlp-pot-provider-rs.zip (extracted to deps/plugins)
// yt-dlp finds the plugin via --plugin-dirs and calls the sidecar automatically.

function detectArch() {
  const a = process.arch; // 'x64' | 'arm64' | ...
  if (a === 'arm64') return 'aarch64';
  return 'x86_64';
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = createWriteStream(dest);
    let expectedSize = null;
    const req = https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        return downloadFile(res.headers.location, dest).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        file.close();
        return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
      }
      expectedSize = res.headers['content-length'] ? Number(res.headers['content-length']) : null;
      res.pipe(file);
      file.on('finish', () => {
        file.close(() => {
          // Verify file size if Content-Length was provided
          if (expectedSize !== null) {
            const actualSize = statSync(dest).size;
            if (actualSize !== expectedSize) {
              return reject(new Error(`Download incomplete: expected ${expectedSize} bytes, got ${actualSize}`));
            }
          }
          resolve();
        });
      });
    });
    req.on('error', reject);
  });
}

// Self-test a binary: run it with --version and check it returns 0.
// Catches corrupted downloads (e.g. truncated PyInstaller binaries
// that fail with "decompression resulted in return code -1" at runtime).
function testBinary(binPath, args = ['--version']) {
  const r = spawnSync(binPath, args, { stdio: 'pipe', timeout: 15000 });
  if (r.error) return false;
  if (r.status !== 0) return false;
  const out = (r.stdout || '').toString();
  // yt-dlp --version returns something like "2026.08.19"
  return out.trim().length > 0;
}

async function provisionDeps() {
  const arch = detectArch();
  const depsDir = CONFIG.DEPS_DIR;
  const pluginsDir = path.join(depsDir, 'plugins');

  // --- yt-dlp standalone binary ---
  // Check if yt-dlp is missing OR corrupted (fails self-test), OR if
  // bgutil-pot or ffmpeg is missing. If any of these is true, run the provision block.
  const ytdlpNeedsFix = !existsSync(CONFIG.YTDLP_PATH) || !testBinary(CONFIG.YTDLP_PATH);
  const bgutilNeedsFix = !existsSync(CONFIG.BGUTIL_POT_PATH);
  const ffmpegNeedsFix = !existsSync(CONFIG.FFMPEG_PATH) || !testBinary(CONFIG.FFMPEG_PATH);
  if (ytdlpNeedsFix || bgutilNeedsFix || ffmpegNeedsFix) {
    console.log(`[provision] Downloading yt-dlp + bgutil-pot + ffmpeg for ${arch}...`);
    mkdirSync(depsDir, { recursive: true });

    // yt-dlp standalone (PyInstaller — bundles Python, no install needed)
    const ytdlpUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux${arch === 'aarch64' ? '_aarch64' : ''}`;
    if (ytdlpNeedsFix) {
      // If the binary exists but fails the self-test, delete it (corrupted download).
      if (existsSync(CONFIG.YTDLP_PATH)) {
        console.warn(`[provision]  yt-dlp binary exists but is corrupted — deleting and re-downloading...`);
        try { unlinkSync(CONFIG.YTDLP_PATH); } catch {}
      }
      // Retry download up to 3 times — GitHub CDN downloads can truncate on slow connections.
      let ytdlpOk = false;
      for (let attempt = 1; attempt <= 3 && !ytdlpOk; attempt++) {
        try {
          console.log(`[provision]  yt-dlp → ${CONFIG.YTDLP_PATH} (attempt ${attempt}/3)`);
          await downloadFile(ytdlpUrl, CONFIG.YTDLP_PATH);
          chmodSync(CONFIG.YTDLP_PATH, 0o755);
          if (testBinary(CONFIG.YTDLP_PATH)) {
            const ver = spawnSync(CONFIG.YTDLP_PATH, ['--version'], { stdio: 'pipe' }).stdout?.toString().trim();
            console.log(`[provision]  yt-dlp verified (${ver})`);
            ytdlpOk = true;
          } else {
            console.warn(`[provision]  yt-dlp download succeeded but binary fails self-test — deleting (attempt ${attempt})...`);
            try { unlinkSync(CONFIG.YTDLP_PATH); } catch {}
          }
        } catch (e) {
          console.warn(`[provision]  yt-dlp download attempt ${attempt} failed: ${e.message}`);
          try { unlinkSync(CONFIG.YTDLP_PATH); } catch {}
        }
      }
      if (!ytdlpOk) {
        console.warn(`[provision]  yt-dlp could not be downloaded after 3 attempts. Trailers will 502.`);
      }
    }

    // bgutil-pot Rust binary (single binary, no runtime deps)
    const bgutilUrl = `https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-pot-linux-${arch}`;
    if (!existsSync(CONFIG.BGUTIL_POT_PATH)) {
      try {
        console.log(`[provision]  bgutil-pot → ${CONFIG.BGUTIL_POT_PATH}`);
        await downloadFile(bgutilUrl, CONFIG.BGUTIL_POT_PATH);
        chmodSync(CONFIG.BGUTIL_POT_PATH, 0o755);
      } catch (e) {
        console.warn(`[provision]  bgutil-pot download failed: ${e.message}. Trailers may fail PO-token.`);
      }
    }

    // ffmpeg static binary — needed to merge adaptive formats
    // (bestvideo+bestaudio). Single fully-static binary, no deps.
    if (ffmpegNeedsFix) {
      const ffmpegArch = arch === 'aarch64' ? 'linuxarm64' : 'linux64';
      const ffmpegUrl = `https://github.com/chodeus/ffmpeg-static/releases/latest/download/ffmpeg-${ffmpegArch}`;
      try {
        console.log(`[provision]  ffmpeg → ${CONFIG.FFMPEG_PATH}`);
        await downloadFile(ffmpegUrl, CONFIG.FFMPEG_PATH);
        chmodSync(CONFIG.FFMPEG_PATH, 0o755);
      } catch (e) {
        console.warn(`[provision]  ffmpeg download failed: ${e.message}. Adaptive merge will fail.`);
      }
    }

    // Plugin zip — extract to deps/plugins
    const pluginZip = path.join(depsDir, 'bgutil-plugin.zip');
    const pluginZipUrl = 'https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-ytdlp-pot-provider-rs.zip';
    try {
      mkdirSync(pluginsDir, { recursive: true });
      const pluginDir = path.join(pluginsDir, 'bgutil-ytdlp-pot-provider');
      if (!existsSync(path.join(pluginDir, 'yt_dlp_plugins'))) {
        console.log(`[provision]  plugin → ${pluginDir}`);
        await downloadFile(pluginZipUrl, pluginZip);
        // Extract zip with unzip if available, else with python3, else manual
        const extract = spawnSync('unzip', ['-o', '-q', pluginZip, '-d', pluginsDir], { stdio: 'pipe' });
        if (extract.status !== 0) {
          const py = spawnSync('python3', ['-m', 'zipfile', '-e', pluginZip, pluginsDir], { stdio: 'pipe' });
          if (py.status !== 0) {
            console.warn(`[provision]  plugin extraction failed. Try: unzip ${pluginZip} -d ${pluginsDir}`);
          }
        }
      }
    } catch (e) {
      console.warn(`[provision]  plugin download failed: ${e.message}`);
    }
  }

  // --- Start bgutil-pot HTTP server if not already running ---
  if (existsSync(CONFIG.BGUTIL_POT_PATH) && !POT_PROCESS) {
    try {
      // Check if already running on the port
      const ping = await fetch(`${CONFIG.POT_PROVIDER_URL}/ping`, { signal: AbortSignal.timeout(2000) });
      if (ping.ok) {
        console.log(`[provision]  bgutil-pot sidecar already running at ${CONFIG.POT_PROVIDER_URL}`);
      } else {
        throw new Error('not ok');
      }
    } catch {
      console.log(`[provision]  Starting bgutil-pot sidecar on port 4416...`);
      POT_PROCESS = spawn(CONFIG.BGUTIL_POT_PATH, ['server', '--host', '127.0.0.1', '--port', '4416', '--verbose'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, RUST_LOG: 'debug' },
      });
      POT_PROCESS.on('error', (e) => {
        console.warn(`[provision]  bgutil-pot spawn failed: ${e.message}`);
        POT_PROCESS = null;
      });
      POT_PROCESS.stdout.on('data', (d) => process.stdout.write(`[bgutil] ${d}`));
      POT_PROCESS.stderr.on('data', (d) => process.stderr.write(`[bgutil] ${d}`));
      POT_PROCESS.on('exit', (code) => {
        console.warn(`[provision]  bgutil-pot exited with code ${code} — restarting in 3s...`);
        POT_PROCESS = null;
        setTimeout(() => {
          if (!POT_PROCESS && existsSync(CONFIG.BGUTIL_POT_PATH)) {
            POT_PROCESS = spawn(CONFIG.BGUTIL_POT_PATH, ['server', '--host', '127.0.0.1', '--port', '4416', '--verbose'], {
              stdio: ['ignore', 'pipe', 'pipe'],
              env: { ...process.env, RUST_LOG: 'debug' },
            });
            POT_PROCESS.stdout.on('data', (d) => process.stdout.write(`[bgutil] ${d}`));
            POT_PROCESS.stderr.on('data', (d) => process.stderr.write(`[bgutil] ${d}`));
            POT_PROCESS.on('exit', (code) => {
              console.warn(`[provision]  bgutil-pot exited again with code ${code}`);
              POT_PROCESS = null;
            });
          }
        }, 3000);
      });
      // Wait for sidecar to be ready
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const p = await fetch(`${CONFIG.POT_PROVIDER_URL}/ping`, { signal: AbortSignal.timeout(1000) });
          if (p.ok) break;
        } catch {}
      }
      console.log(`[provision]  bgutil-pot sidecar ready at ${CONFIG.POT_PROVIDER_URL}`);
    }
  }
}

let POT_PROCESS = null;

// --------------------------------------------------------------------------
// Cloudflare WARP management (userspace WireGuard — no root, no systemd)
// --------------------------------------------------------------------------
// WARP gives the server a Cloudflare IP instead of a datacenter IP. YouTube
// doesn't block Cloudflare IPs, so all 403/bot-check errors disappear when
// yt-dlp runs through the WARP SOCKS5 proxy.
//
// This implementation uses two userspace binaries that need no root, no
// systemd, no D-Bus, and no kernel WireGuard:
//   - wgcf:      registers a free Cloudflare WARP account and generates a
//                WireGuard config (wgcf.conf)
//   - wireproxy: userspace WireGuard client that reads the config and exposes
//                a SOCKS5 proxy on 127.0.0.1:40000
//
// Both are auto-downloaded from GitHub releases into CONFIG.WARP_DIR on first
// startup. Works inside Docker containers (Pterodactyl, etc.).
//
// ensureWarp() checks if wireproxy is already running and the tunnel is alive.
// If not, it downloads the binaries, registers WARP, generates the config,
// starts wireproxy, and verifies the tunnel with Cloudflare's trace endpoint.

let WARP_PROCESS = null;   // wireproxy child process
let WARP_STARTED = false;  // wireproxy successfully started + verified this session

function warpDir() {
  if (!existsSync(CONFIG.WARP_DIR)) mkdirSync(CONFIG.WARP_DIR, { recursive: true });
  return CONFIG.WARP_DIR;
}

// Detect the architecture and return { wgcfUrl, wireproxyUrl }.
function getWarpDownloadUrls() {
  const arch = process.arch; // 'x64' or 'arm64'
  const archName = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : arch;
  return {
    wgcf: `https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_${archName}`,
    wireproxy: `https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_${archName}.tar.gz`,
  };
}

// Download wgcf and wireproxy binaries if not already present.
async function downloadWarpBinaries() {
  const dir = warpDir();
  const urls = getWarpDownloadUrls();

  // --- wgcf ---
  const wgcfPath = path.join(dir, 'wgcf');
  if (!existsSync(wgcfPath)) {
    console.log(`[warp] Downloading wgcf...`);
    await downloadFile(urls.wgcf, wgcfPath);
    chmodSync(wgcfPath, 0o755);
    console.log(`[warp] wgcf downloaded (${wgcfPath})`);
  } else {
    console.log(`[warp] wgcf already present at ${wgcfPath}`);
  }

  // --- wireproxy ---
  // Released as a .tar.gz containing the wireproxy binary.
  const wireproxyTarPath = path.join(dir, 'wireproxy.tar.gz');
  const wireproxyPath = path.join(dir, 'wireproxy');
  if (!existsSync(wireproxyPath)) {
    console.log(`[warp] Downloading wireproxy...`);
    await downloadFile(urls.wireproxy, wireproxyTarPath);
    // Extract the binary from the tarball (tar.gz format).
    const extract = spawnSync('tar', ['-xzf', wireproxyTarPath, '-C', dir], { stdio: 'pipe', timeout: 30000 });
    if (extract.error || extract.status !== 0) {
      // Fallback: try extracting with Node.js (no tar binary available)
      console.log(`[warp] tar not available, extracting with Node.js...`);
      const zlib = await import('node:zlib');
      const raw = readFileSync(wireproxyTarPath);
      const decompressed = zlib.gunzipSync(raw);
      // Parse tar format manually: 512-byte headers + file data
      // Find the 'wireproxy' entry
      let offset = 0;
      while (offset < decompressed.length) {
        const name = decompressed.slice(offset, offset + 100).toString('utf-8').replace(/\0/g, '').trim();
        if (!name) break;
        const sizeStr = decompressed.slice(offset + 124, offset + 136).toString('utf-8').replace(/\0/g, '').trim();
        const size = parseInt(sizeStr, 8);
        const typeFlag = decompressed.slice(offset + 156, offset + 157).toString('utf-8');
        if (name === 'wireproxy' && (typeFlag === '0' || typeFlag === '\0')) {
          const fileData = decompressed.slice(offset + 512, offset + 512 + size);
          writeFileSync(wireproxyPath, fileData);
          chmodSync(wireproxyPath, 0o755);
          break;
        }
        // Skip to next entry (size is padded to 512-byte boundary)
        offset += 512 + Math.ceil(size / 512) * 512;
      }
    }
    if (existsSync(wireproxyPath)) {
      chmodSync(wireproxyPath, 0o755);
      console.log(`[warp] wireproxy extracted (${wireproxyPath})`);
    } else {
      throw new Error('wireproxy binary not found after extraction');
    }
    // Clean up tarball
    try { unlinkSync(wireproxyTarPath); } catch {}
  } else {
    console.log(`[warp] wireproxy already present at ${wireproxyPath}`);
  }

  return { wgcfPath, wireproxyPath };
}

// Run wgcf with args. Runs in WARP_DIR so wgcf generate creates
// wgcf.conf in the right place (wgcf writes to cwd by default).
function wgcf(args, opts = {}) {
  return spawnSync(path.join(CONFIG.WARP_DIR, 'wgcf'), args, {
    stdio: opts.stdio || 'pipe',
    timeout: opts.timeout || 30000,
    cwd: CONFIG.WARP_DIR,
  });
}

// Check if the WARP SOCKS5 proxy is alive by hitting Cloudflare's trace
// endpoint through it. Returns true if warp=on.
async function verifyWarpTunnel(proxyHost, proxyPort) {
  // Use a small fetch through the SOCKS5 proxy via Node's built-in fetch
  // (Node 20+ doesn't support SOCKS5 in fetch directly, so we test with
  // a raw TCP connection to check the SOCKS5 handshake + a simple HTTP
  // request through it).
  try {
    // First check: can we reach the proxy port?
    const net = await import('node:net');
    const testSocket = net.createConnection({ host: proxyHost, port: proxyPort, timeout: 5000 });
    await new Promise((resolve, reject) => {
      testSocket.on('connect', resolve);
      testSocket.on('error', reject);
      testSocket.on('timeout', () => { testSocket.destroy(); reject(new Error('timeout')); });
    });
    testSocket.destroy();

    // Second check: send a SOCKS5 handshake + HTTP GET through it.
    // We need to implement a minimal SOCKS5 client to verify the tunnel.
    const target = '1.1.1.1';
    const targetPort = 80;

    const sock = net.createConnection({ host: proxyHost, port: proxyPort, timeout: 10000 });

    // SOCKS5 handshake: greeting — version 5, 1 method, no-auth (0x00)
    sock.write(Buffer.from([0x05, 0x01, 0x00]));

    // Server should reply with [0x05, 0x00] (greeting accepted, no auth)
    const helloResp = await new Promise((resolve, reject) => {
      sock.once('data', resolve);
      sock.once('error', reject);
      sock.once('timeout', () => { sock.destroy(); reject(new Error('timeout')); });
    });

    if (helloResp.length < 2 || helloResp[0] !== 0x05 || helloResp[1] !== 0x00) {
      sock.destroy();
      return false;
    }

    // Send CONNECT request: SOCKS5, CONNECT, 0.0.0.0, 1.1.1.1:80
    const connectReq = Buffer.alloc(10);
    connectReq[0] = 0x05;     // version
    connectReq[1] = 0x01;     // CONNECT
    connectReq[2] = 0x00;     // reserved
    connectReq[3] = 0x01;     // ATYP = IPv4
    connectReq.writeUInt32BE(0x01010101, 4); // 1.1.1.1
    connectReq.writeUInt16BE(80, 8);         // port 80
    sock.write(connectReq);

    const connectResp = await new Promise((resolve, reject) => {
      sock.once('data', resolve);
      sock.once('error', reject);
      sock.once('timeout', () => { sock.destroy(); reject(new Error('timeout')); });
    });

    if (connectResp.length >= 2 && connectResp[0] === 0x05 && connectResp[1] === 0x00) {
      // Success! Now send HTTP GET to check warp=on
      const httpReq = `GET /cdn-cgi/trace HTTP/1.0\r\nHost: cloudflare.com\r\nConnection: close\r\n\r\n`;
      sock.write(httpReq);
      const traceData = await new Promise((resolve, reject) => {
        sock.once('data', resolve);
        sock.once('end', resolve);
        sock.once('error', reject);
        sock.once('timeout', () => { sock.destroy(); reject(new Error('timeout')); });
      });
      const traceText = traceData.toString();
      sock.destroy();
      return traceText.includes('warp=on');
    }
    sock.destroy();
    return false;
  } catch (e) {
    console.warn(`[warp] Tunnel verification failed: ${e.message}`);
    return false;
  }
}

// Start wireproxy with the generated config.
function startWireproxy(wireproxyPath) {
  const dir = warpDir();
  // wgcf generate creates "wgcf-profile.conf" (newer versions) or "wgcf.conf" (older).
  // Check for both, prefer wgcf-profile.conf.
  let configPath = path.join(dir, 'wgcf-profile.conf');
  if (!existsSync(configPath)) {
    configPath = path.join(dir, 'wgcf.conf');
  }

  // Ensure config exists
  if (!existsSync(configPath)) {
    console.warn(`[warp] WireGuard config not found — generating...`);
    const gen = wgcf(['generate'], { timeout: 30000 });
    const genOut = (gen.stdout || '').toString() + (gen.stderr || '').toString();
    if (gen.status !== 0) {
      console.warn(`[warp] wgcf generate failed: ${genOut.slice(0, 200)}`);
      return false;
    }
    // Check for both possible filenames after generation
    let newPath = path.join(dir, 'wgcf-profile.conf');
    if (!existsSync(newPath)) {
      newPath = path.join(dir, 'wgcf.conf');
    }
    if (!existsSync(newPath)) {
      console.warn(`[warp] wgcf generate exited 0 but config file still missing`);
      console.warn(`[warp] wgcf generate output: ${genOut.slice(0, 200) || '(empty)'}`);
      return false;
    }
    configPath = newPath;
    console.log(`[warp] WireGuard config generated at ${configPath}`);
  }

  // Add SOCKS5 section to the config if not present
  const configContent = readFileSync(configPath, 'utf-8');
  if (!configContent.includes('[Socks5]')) {
    const newConfig = configContent + `\n[Socks5]\nBindAddress = ${CONFIG.WARP_PROXY_HOST}:${CONFIG.WARP_PROXY_PORT}\n`;
    writeFileSync(configPath, newConfig);
    console.log(`[warp] Added [Socks5] section to wireproxy config`);
  }

  // Kill existing wireproxy if running
  if (WARP_PROCESS) {
    try { WARP_PROCESS.kill('SIGKILL'); } catch {}
    WARP_PROCESS = null;
  }

  console.log(`[warp] Starting wireproxy on ${CONFIG.WARP_PROXY_HOST}:${CONFIG.WARP_PROXY_PORT}...`);
  WARP_PROCESS = spawn(wireproxyPath, ['-c', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  WARP_PROCESS.on('error', (e) => {
    console.warn(`[warp] wireproxy spawn failed: ${e.message}`);
    WARP_PROCESS = null;
    WARP_STARTED = false;
  });

  WARP_PROCESS.stdout.on('data', (d) => process.stdout.write(`[wireproxy] ${d}`));
  WARP_PROCESS.stderr.on('data', (d) => process.stderr.write(`[wireproxy] ${d}`));

  WARP_PROCESS.on('exit', (code, signal) => {
    console.warn(`[warp] wireproxy exited (code=${code}, signal=${signal})`);
    WARP_PROCESS = null;
    WARP_STARTED = false;
    // Auto-restart after 5 seconds
    setTimeout(() => {
      if (!WARP_PROCESS && CONFIG.WARP_ENABLED) {
        console.log('[warp] wireproxy exited — restarting in 5s...');
        setTimeout(() => {
          if (existsSync(wireproxyPath)) {
            try {
              WARP_PROCESS = spawn(wireproxyPath, ['-c', configPath], {
                stdio: ['ignore', 'pipe', 'pipe'],
              });
              WARP_PROCESS.stdout.on('data', (d) => process.stdout.write(`[wireproxy] ${d}`));
              WARP_PROCESS.stderr.on('data', (d) => process.stderr.write(`[wireproxy] ${d}`));
              WARP_PROCESS.on('exit', (code, signal) => {
                console.warn(`[warp] wireproxy exited again (code=${code}, signal=${signal})`);
                WARP_PROCESS = null;
                WARP_STARTED = false;
              });
            } catch (e) {
              console.warn(`[warp] wireproxy restart failed: ${e.message}`);
            }
          }
        }, 3000);
      }
    }, 2000);
  });

  return true;
}

// Main WARP setup function. Called once on startup.
async function ensureWarp() {
  if (!CONFIG.WARP_ENABLED) {
    console.log('[warp] WARP disabled (WARP_ENABLED=0) — skipping');
    return;
  }

  // If already started and verified this session, skip.
  if (WARP_STARTED) {
    console.log('[warp] WARP proxy already running and verified');
    return;
  }

  // Check if wireproxy is already running on our port.
  const alreadyRunning = await verifyWarpTunnel(CONFIG.WARP_PROXY_HOST, CONFIG.WARP_PROXY_PORT);
  if (alreadyRunning) {
    console.log(`[warp] WARP tunnel already alive on ${CONFIG.WARP_PROXY_HOST}:${CONFIG.WARP_PROXY_PORT}`);
    WARP_STARTED = true;
    return;
  }

  // 1. Download wgcf + wireproxy binaries.
  console.log('[warp] Setting up WARP proxy...');
  let binaries;
  try {
    binaries = await downloadWarpBinaries();
  } catch (e) {
    console.warn(`[warp] Failed to download WARP binaries: ${e.message}`);
    console.warn('[warp] Trailer downloads will use direct connection (may be blocked).');
    return;
  }

  // 2. Register WARP account (if not already registered).
  const dir = warpDir();
  const wgcfPath = path.join(dir, 'wgcf');

  // Check if registration already exists
  const regCheck = wgcf(['register', '--accept-tos'], { timeout: 30000 });
  const regOut = (regCheck.stdout || '').toString() + (regCheck.stderr || '').toString();
  if (regCheck.status === 0 || regOut.includes('Success') || regOut.includes('already')) {
    console.log('[warp] WARP account registered (or already registered)');
  } else {
    console.log(`[warp] Registration result: ${regOut.slice(0, 150) || 'unknown'}`);
  }

  // 3. Generate WireGuard config.
  const gen = wgcf(['generate'], { timeout: 30000 });
  const genOut = (gen.stdout || '').toString() + (gen.stderr || '').toString();
  if (gen.status !== 0) {
    console.warn(`[warp] wgcf generate failed: ${genOut.slice(0, 200)}`);
    console.warn('[warp] Attempting direct generate from existing config...');
  }

  // 4. Start wireproxy.
  if (!startWireproxy(binaries.wireproxyPath)) {
    console.warn('[warp] wireproxy failed to start');
    return;
  }

  // 5. Wait for tunnel to establish (WireGuard handshake + SOCKS5).
  console.log('[warp] Waiting for WireGuard tunnel to establish...');
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const ok = await verifyWarpTunnel(CONFIG.WARP_PROXY_HOST, CONFIG.WARP_PROXY_PORT);
    if (ok) {
      console.log(`[warp] WARP tunnel verified — yt-dlp routes through ${CONFIG.YTDLP_PROXY}`);
      WARP_STARTED = true;
      return;
    }
    if (i % 5 === 0 && i > 0) {
      console.log(`[warp] Still waiting for tunnel... (${i}s)`);
    }
  }

  // 6. Tunnel didn't establish — try rotating WARP identity (new registration).
  console.warn('[warp] Tunnel did not establish — rotating WARP identity...');
  try {
    // Delete old registration and re-register
    const rm = spawnSync(wgcfPath, ['register', 'delete'], { stdio: 'pipe', timeout: 15000 });
    const reReg = spawnSync(wgcfPath, ['register', '--accept-tos'], { stdio: 'pipe', timeout: 30000 });
    const reGen = spawnSync(wgcfPath, ['generate'], { stdio: 'pipe', timeout: 30000 });
    console.log(`[warp] Re-registered WARP (delete=${rm.status}, register=${reReg.status}, generate=${reGen.status})`);

    // Restart wireproxy with new config
    if (!startWireproxy(binaries.wireproxyPath)) {
      console.warn('[warp] wireproxy restart failed after rotation');
      return;
    }

    // Wait again
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const ok = await verifyWarpTunnel(CONFIG.WARP_PROXY_HOST, CONFIG.WARP_PROXY_PORT);
      if (ok) {
        console.log(`[warp] WARP tunnel verified after rotation — yt-dlp routes through ${CONFIG.YTDLP_PROXY}`);
        WARP_STARTED = true;
        return;
      }
    }
  } catch (e) {
    console.warn(`[warp] WARP rotation failed: ${e.message}`);
  }

  console.warn('[warp] WARP tunnel could not be established. Trailer downloads may fail.');
}

// --------------------------------------------------------------------------
// yt-dlp invocation (uses provisioned binary + plugin + sidecar)
// --------------------------------------------------------------------------

if (CONFIG.AUTO_PROVISION) {
  // Provision yt-dlp + bgutil-pot sidecar before serving (non-blocking —
  // the server starts immediately and trailers 502 until provisioning done).
  provisionDeps().then(() => {
    const r = spawnSync(CONFIG.YTDLP_PATH, ['--version'], { stdio: 'ignore' });
    if (r.error || r.status !== 0) {
      console.warn(`[warn] yt-dlp not ready at '${CONFIG.YTDLP_PATH}' — trailer streaming (/y, /p) will return 502.`);
    } else {
      console.log(`[info] yt-dlp ready (${CONFIG.YTDLP_PATH}). PO-token sidecar: ${CONFIG.POT_PROVIDER_URL}`);
    }
  }).catch((e) => {
    console.warn(`[provision] provisioning error: ${e.message} — trailers will 502.`);
  });
} else {
  console.log('[info] AUTO_PROVISION disabled — trailers require manual yt-dlp + bgutil install.');
}

// Ensure WARP proxy is running (independent of yt-dlp provisioning).
// Gives yt-dlp a Cloudflare IP so YouTube doesn't block datacenter IPs.
ensureWarp().catch((e) => console.warn(`[warp] error: ${e.message}`));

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
});
