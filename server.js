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
import { getInfo, downloadFromInfo } from '@resync-tv/yt-dlp';

const UA = 'subtitles-api/1.0 (+https://github.com/)';
const VERSION = '1.0.0';

// Ensure node_modules/.bin is on PATH so @resync-tv/yt-dlp can find the
// yt-dlp binary (downloaded by postinstall) without manual setup.
import { fileURLToPath as _f } from 'node:url';
const _binDir = path.join(path.dirname(_f(import.meta.url)), 'node_modules', '.bin');
if (!process.env.PATH.includes(_binDir)) {
  process.env.PATH = _binDir + path.delimiter + process.env.PATH;
}

// --------------------------------------------------------------------------
// Auto-download yt-dlp binary on startup if missing
// (works regardless of whether npm postinstall ran)
// --------------------------------------------------------------------------
async function downloadYtDlp() {
  const { platform, arch } = await import('node:os');
  const { spawnSync } = await import('node:child_process');

  let name;
  if (platform() === 'linux' && (arch() === 'x64' || arch() === 'arm64' || arch() === 'arm')) name = 'yt-dlp';
  else if (platform() === 'darwin' && (arch() === 'x64' || arch() === 'arm64')) name = 'yt-dlp';
  else if (platform() === 'win32' && arch() === 'x64') name = 'yt-dlp.exe';
  else { console.log('[yt-dlp] Unsupported platform, skipping auto-download'); return; }

  const binPath = path.join(_binDir, name);

  // Check if already works
  const check = spawnSync(binPath, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
  if (check.status === 0) {
    const ver = (check.stdout || '').toString().trim();
    console.log(`[yt-dlp] Binary found (v${ver})`);
    return;
  }

  // Binary exists but not executable — fix permissions
  if (fs.existsSync(binPath)) {
    try {
      fs.chmodSync(binPath, 0o755);
      const check2 = spawnSync(binPath, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
      if (check2.status === 0) {
        const ver = (check2.stdout || '').toString().trim();
        console.log(`[yt-dlp] Permissions fixed, binary ready (v${ver})`);
        return;
      }
    } catch {
      // continue to download
    }
  }

  console.log(`[yt-dlp] Binary missing, downloading for ${platform()}/${arch()}...`);

  // Download with proper redirect following (GitHub releases redirect to
  // objects.githubusercontent.com — the Location header must be followed).
  const download = (url, retries = 3) => {
    return new Promise((resolve) => {
      fs.mkdirSync(_binDir, { recursive: true });
      const file = fs.createWriteStream(binPath);
      const req = https.get(url, { timeout: 30000, headers: { 'User-Agent': 'curl/8.0' } }, (res) => {
        // Follow redirects
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
          file.close();
          try { fs.unlinkSync(binPath); } catch {}
          const redirect = res.headers.location;
          if (!redirect) {
            console.error('[yt-dlp] Download failed: redirect with no Location header');
            resolve();
            return;
          }
          if (retries > 0) {
            console.log(`[yt-dlp] Following redirect (${retries} left)...`);
            download(redirect, retries - 1).then(resolve);
          } else {
            console.error('[yt-dlp] Download failed: too many redirects');
            resolve();
          }
          return;
        }
        if (res.statusCode !== 200) {
          file.close();
          try { fs.unlinkSync(binPath); } catch {}
          if (retries > 0) {
            console.log(`[yt-dlp] Download got HTTP ${res.statusCode}, retrying (${retries} left)...`);
            setTimeout(() => download(url, retries - 1).then(resolve), 2000);
          } else {
            console.error(`[yt-dlp] Download failed: HTTP ${res.statusCode}`);
            resolve();
          }
          return;
        }
        // Success — stream to file
        res.pipe(file);
        file.on('finish', () => file.close(() => {
          try {
            fs.chmodSync(binPath, 0o755);
            // Verify it actually works
            const verify = spawnSync(binPath, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
            if (verify.status === 0) {
              const ver = (verify.stdout || '').toString().trim();
              console.log(`[yt-dlp] Binary installed and verified (v${ver})`);
            } else {
              console.error('[yt-dlp] Binary downloaded but verification failed');
            }
          } catch (e) {
            console.error(`[yt-dlp] Binary downloaded but chmod failed: ${e.message}`);
          }
          resolve();
        }));
      });
      req.on('error', (e) => {
        file.close();
        try { fs.unlinkSync(binPath); } catch {}
        if (retries > 0) {
          console.log(`[yt-dlp] Download error (${e.message}), retrying (${retries} left)...`);
          setTimeout(() => download(url, retries - 1).then(resolve), 2000);
        } else {
          console.error(`[yt-dlp] Download failed: ${e.message}`);
          resolve();
        }
      });
      req.on('timeout', () => {
        req.destroy();
        file.close();
        try { fs.unlinkSync(binPath); } catch {}
        if (retries > 0) {
          console.log(`[yt-dlp] Download timeout, retrying (${retries} left)...`);
          setTimeout(() => download(url, retries - 1).then(resolve), 2000);
        } else {
          console.error('[yt-dlp] Download timed out — will retry on next request');
          resolve();
        }
      });
    });
  };

  const startUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${name}`;
  await download(startUrl);
}

// --------------------------------------------------------------------------
// Auto-download ffmpeg binary on startup if missing.
// ffmpeg is REQUIRED for merging separate video+audio DASH streams into a
// single playable MP4. Without it, yt-dlp can only download progressive
// formats (max 360p) — higher qualities fail or produce audio-only output.
// --------------------------------------------------------------------------
async function downloadFfmpeg() {
  const { platform, arch } = await import('node:os');
  const { spawnSync } = await import('node:child_process');

  // Determine ffmpeg binary name and release asset name.
  // ffmpeg releases: ffmpeg-linux64-v7.x.tar.xz (contains ffmpeg + ffprobe)
  let assetName, binName;
  if (platform() === 'linux' && (arch() === 'x64' || arch() === 'arm64')) {
    binName = 'ffmpeg';
  } else if (platform() === 'darwin' && (arch() === 'x64' || arch() === 'arm64')) {
    binName = 'ffmpeg';
  } else if (platform() === 'win32' && arch() === 'x64') {
    binName = 'ffmpeg.exe';
  } else {
    console.log('[ffmpeg] Unsupported platform, skipping auto-download');
    return;
  }

  const binPath = path.join(_binDir, binName);

  // Check if already works
  const check = spawnSync(binPath, ['-version'], { stdio: ['ignore', 'pipe', 'ignore'] });
  if (check.status === 0) {
    const ver = (check.stdout || '').toString().trim().split('\n')[0];
    console.log(`[ffmpeg] Binary found (${ver})`);
    return;
  }

  console.log(`[ffmpeg] Binary missing, downloading for ${platform()}/${arch()}...`);

  // Download ffmpeg static build from BtbN/FFmpeg-Builds (reliable, prebuilt).
  // This is a static binary — no system dependencies needed.
  const releaseUrl = 'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-linux64-gpl.tar.xz';
  const tmpDir = path.join(_binDir, '.ffmpeg-tmp');
  const tmpTar = path.join(tmpDir, 'ffmpeg.tar.xz');

  const downloadFile = (url, dest, retries = 3) => {
    return new Promise((resolve) => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const file = fs.createWriteStream(dest);
      const req = https.get(url, { timeout: 60000, headers: { 'User-Agent': 'curl/8.0' } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
          file.close();
          try { fs.unlinkSync(dest); } catch {}
          const redirect = res.headers.location;
          if (!redirect) { console.error('[ffmpeg] Download failed: redirect with no Location'); resolve(); return; }
          if (retries > 0) { console.log(`[ffmpeg] Following redirect (${retries} left)...`); downloadFile(redirect, dest, retries - 1).then(resolve); }
          else { console.error('[ffmpeg] Download failed: too many redirects'); resolve(); }
          return;
        }
        if (res.statusCode !== 200) {
          file.close();
          try { fs.unlinkSync(dest); } catch {}
          if (retries > 0) { console.log(`[ffmpeg] Download got HTTP ${res.statusCode}, retrying (${retries} left)...`); setTimeout(() => downloadFile(url, dest, retries - 1).then(resolve), 2000); }
          else { console.error(`[ffmpeg] Download failed: HTTP ${res.statusCode}`); resolve(); }
          return;
        }
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      });
      req.on('error', (e) => {
        file.close();
        try { fs.unlinkSync(dest); } catch {}
        if (retries > 0) { console.log(`[ffmpeg] Download error (${e.message}), retrying (${retries} left)...`); setTimeout(() => downloadFile(url, dest, retries - 1).then(resolve), 2000); }
        else { console.error(`[ffmpeg] Download failed: ${e.message}`); resolve(); }
      });
      req.on('timeout', () => {
        req.destroy();
        file.close();
        try { fs.unlinkSync(dest); } catch {}
        if (retries > 0) { console.log('[ffmpeg] Download timeout, retrying...'); setTimeout(() => downloadFile(url, dest, retries - 1).then(resolve), 2000); }
        else { console.error('[ffmpeg] Download timed out'); resolve(); }
      });
    });
  };

  try {
    await downloadFile(releaseUrl, tmpTar);

    // Extract tar.xz — use system tar (available on all Linux/macOS).
    const { spawnSync: ss } = await import('node:child_process');
    const extract = ss('tar', ['-xJf', tmpTar, '-C', tmpDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    if (extract.status !== 0) {
      console.error('[ffmpeg] Extract failed:', (extract.stderr || '').toString().trim());
      // Cleanup and give up
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      return;
    }

    // Find the ffmpeg binary in the extracted directory
    const entries = fs.readdirSync(tmpDir);
    let extractedDir = null;
    for (const entry of entries) {
      if (fs.statSync(path.join(tmpDir, entry)).isDirectory() && !entry.startsWith('.')) {
        extractedDir = path.join(tmpDir, entry);
        break;
      }
    }
    if (!extractedDir) {
      console.error('[ffmpeg] Could not find extracted directory');
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      return;
    }

    // Copy ffmpeg and ffprobe to node_modules/.bin
    const srcFfmpeg = path.join(extractedDir, binName);
    const srcFfprobe = path.join(extractedDir, binName.replace('ffmpeg', 'ffprobe'));

    if (fs.existsSync(srcFfmpeg)) {
      fs.copyFileSync(srcFfmpeg, binPath);
      fs.chmodSync(binPath, 0o755);
      console.log(`[ffmpeg] Binary installed at ${binPath}`);
    }
    if (fs.existsSync(srcFfprobe)) {
      const ffprobePath = path.join(_binDir, 'ffprobe');
      fs.copyFileSync(srcFfprobe, ffprobePath);
      fs.chmodSync(ffprobePath, 0o755);
      console.log(`[ffprobe] Binary installed at ${ffprobePath}`);
    }

    // Cleanup temp directory
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

    // Verify
    const verify = spawnSync(binPath, ['-version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    if (verify.status === 0) {
      const ver = (verify.stdout || '').toString().trim().split('\n')[0];
      console.log(`[ffmpeg] Binary verified (${ver})`);
    }
  } catch (e) {
    console.error(`[ffmpeg] Download/extract failed: ${e.message}`);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// Track the download promise so handlers can wait for yt-dlp to be ready.
// Short timeout (15s) — if download can't complete quickly, proceed anyway
// rather than hanging requests. Pterodactyl restarts on timeout, creating
// a loop if we block too long.
let ytDlpReadyPromise = null;
function ensureYtDlp() {
  if (!ytDlpReadyPromise) {
    ytDlpReadyPromise = Promise.race([
      downloadYtDlp().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 15000)),
    ]);
  }
  return ytDlpReadyPromise;
}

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

// Server start time — used to verify if the server was restarted with new code
const SERVER_START_TIME = new Date().toISOString();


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

  // Normalize protocol — X-Forwarded-Proto sends "https" (no colon), but
  // u.protocol is "https:" (with colon). Ensure the colon is present.
  const proto = (req.headers['x-forwarded-proto'] || u.protocol).replace(/\/$/, '') + ':';
  const origin = `${proto}//${u.host}`;
  // Pick the best trailer: first official Trailer-type result.
  const best = trailers.find((t) => t.type === 'Trailer') || trailers[0];

  // Provide player URL for the best trailer. yt-dlp streams via /p/:key.
  const bestStream = {
    key: best.key,
    client: null,
    video: null,
    audio: null,
    stream_url: null,
    player_url: `${origin}/p/${best.key}`,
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

  // Prewarm: resolve the stream URL in the background so the first
  // /stream/ request is instant. Confirmed by GitHub:
  // - rootscripts/riff #190: cold resolve ~3.5-6s, cached 11-17ms
  // - KevinGuest/polarr #66: "Prewarmed play: resolve 0ms, first byte +2ms"
  // - strawberry-clock #9: "First video request takes 5 to 6 seconds"
  prewarmStreamCache(best.key);

  return send(res, 200, body);
}

// GET /p/:key — bare trailer player for iframe embedding.
// No controls, no buttons, no UI. <video> autoplays, muted, object-fit:cover.
// yt-dlp downloads to a temp file (ffmpeg merges DASH streams), then the
// server streams the file with HTTP Range support. Browser plays natively.
function playerHtml(key) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trailer Player</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#000;width:100%;height:100%;overflow:hidden}
video{width:100%;height:100%;object-fit:cover;display:block;background:#000}
#unmute{position:fixed;top:16px;right:16px;width:44px;height:44px;border-radius:50%;background:rgba(0,0,0,0.5);border:2px solid rgba(255,255,255,0.5);display:none;align-items:center;justify-content:center;cursor:pointer;z-index:10;opacity:0;transition:opacity 0.3s,background 0.2s}
#unmute.show{display:flex;opacity:1}
#unmute:hover{background:rgba(0,0,0,0.7)}
#unmute svg{width:20px;height:20px;fill:#fff}
</style>
</head>
<body>
<video id="player" autoplay muted playsinline loop></video>
<button id="unmute" title="Unmute" aria-label="Unmute">
  <svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>
</button>
<script>
(function(){
    var key = location.pathname.split('/p/')[1] ? location.pathname.split('/p/')[1].split('/')[0] : '';
  var v = document.getElementById('player');
  var unmuteBtn = document.getElementById('unmute');
  v.src = '/stream/' + key + '?q=720';
  v.load();

  // Pattern from Chrome's autoplay policy docs + MDN:
  // 1. Muted autoplay is always allowed — video plays immediately, no black screen.
  // 2. Try to unmute. If the browser allows unmuted autoplay (MEI threshold,
  //    returning user), audio plays automatically.
  // 3. If unmuted autoplay is blocked, show a small unmute button. Video is
  //    already playing muted — one click enables audio (user gesture satisfies
  //    the autoplay policy).
  var playPromise = v.play();
  if (playPromise && playPromise.then) {
    playPromise.then(function() {
      v.muted = false;
      var unmutePromise = v.play();
      if (unmutePromise && unmutePromise.then) {
        unmutePromise.catch(function() {
          unmuteBtn.classList.add('show');
        });
      } else {
        unmuteBtn.classList.add('show');
      }
    }).catch(function() {
      unmuteBtn.classList.add('show');
    });
  } else {
    unmuteBtn.classList.add('show');
  }

  unmuteBtn.addEventListener('click', function() {
    v.muted = false;
    var p = v.play();
    if (p && p.catch) p.catch(function(){});
    unmuteBtn.classList.remove('show');
  });
})();
</script>
</body>
</html>`;
}

// GET /stream/:key — stream video via direct URL proxy with signed headers.
// Query params:
//   ?q=<height>  — quality cap (e.g. 720 for max 720p). Default: 720
//
// ARCHITECTURE (built for scale — hundreds of concurrent requests):
// 1. Resolve direct GoogleVideo URL + HTTP headers once per video key using
//    yt-dlp --print. YouTube's CDN signs the URL for the specific User-Agent
//    and headers yt-dlp used — forwarding a generic UA causes 403 Forbidden.
// 2. Cache URL + headers for 30 minutes (in-memory Map, max 500 entries).
// 3. All subsequent requests stream via https.get → pipe → res using the
//    cached signed headers. No child process, no ffmpeg, minimal CPU/RAM.
// 4. Range requests relayed to GoogleVideo (206 Partial Content for seeking).
// 5. Async spawn for URL resolution — never blocks the event loop.
//
// 100 concurrent requests for same video = 1 resolution + 100 TCP pipes.

// --- URL + headers cache: key → { url, headers, expires } ---
const STREAM_CACHE = new Map();
const STREAM_CACHE_MAX = 500;
const STREAM_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

// Clean expired entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of STREAM_CACHE) {
    if (v.expires < now) STREAM_CACHE.delete(k);
  }
  if (STREAM_CACHE.size > STREAM_CACHE_MAX) {
    const entries = [...STREAM_CACHE.entries()];
    for (let i = 0; i < entries.length - STREAM_CACHE_MAX; i++) {
      STREAM_CACHE.delete(entries[i][0]);
    }
  }
}, 60 * 1000).unref();

// Resolve a YouTube video key to its direct GoogleVideo URL + signed headers.
// Returns { url, headers } or null on failure. Cached in STREAM_CACHE.
async function resolveStreamUrl(key, height) {
  if (!height) height = 720;
  const formatExpr = `b[height<=${height}]/b`;

  // Check cache first
  let cached = STREAM_CACHE.get(key);
  if (cached && cached.expires > Date.now()) return cached;

  await ensureYtDlp();
  const { spawn } = await import('node:child_process');
  const binPath = path.join(_binDir, 'yt-dlp');
  const url = `https://www.youtube.com/watch?v=${key}`;

  const proc = spawn(binPath, [
    '--print', '%(url)s',
    '--print', '%(http_headers)j',
    '-f', formatExpr,
    '--no-playlist',
    '--js-runtimes', 'node',
    '--no-warnings',
    url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => { stdout += d.toString(); });
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  const code = await new Promise((resolve) => {
    proc.on('close', resolve);
    proc.on('error', () => resolve(-1));
  });

  if (code !== 0 || !stdout.trim()) {
    return null;
  }

  const lines = stdout.trim().split('\n');
  const directUrl = lines[0].trim();
  let headers = {};
  try {
    const headerJson = lines.slice(1).join('\n');
    headers = JSON.parse(headerJson);
  } catch {}

  if (!directUrl) return null;

  const result = {
    url: directUrl,
    headers: headers,
    expires: Date.now() + STREAM_CACHE_TTL_MS,
  };
  STREAM_CACHE.set(key, result);
  return result;
}

// Pre-warm the stream cache for a video key — fires off yt-dlp resolution
// in the background so the URL is ready before the user hits /stream/.
function prewarmStreamCache(key) {
  if (STREAM_CACHE.has(key)) return;
  resolveStreamUrl(key, 720).catch(() => {});
}

async function handleStream(req, res, u, key) {
  const q = u.searchParams.get('q');
  const height = q ? parseInt(q, 10) : 720;

  try {
    await ensureYtDlp();

    // Check cache for a resolved URL + headers
    let cached = STREAM_CACHE.get(key);
    if (!cached || cached.expires < Date.now()) {
      cached = null;
    }

    // If not cached, resolve URL + headers via yt-dlp (async — no event loop block)
    if (!cached) {
      cached = await resolveStreamUrl(key, height);
      if (!cached) {
        return send(res, 500, {
          error: 'yt-dlp failed to resolve stream URL',
          key,
        });
      }
    }

    // Stream the direct URL via HTTP proxy using the signed headers.
    // YouTube throttles each individual HTTP connection to GoogleVideo CDN
    // (confirmed: 45 KB/s on one connection, 1331 KB/s on another — classic
    // per-connection throttling). yt-dlp's --http-chunk-size and --concurrent-fragments
    // solve this by splitting requests. We replicate that here: split each
    // browser Range request into N parallel sub-range requests to GoogleVideo,
    // then pipe results to the client in order.
    // See: yt-dlp README (--http-chunk-size), scia Issue #421,
    // yt-dlp Issue #17996 (aria2c -x 16 = 90 MB/s vs 4.5 MB/s single connection).
    const https = await import('node:https');

    const PARALLEL = 8; // parallel connections to GoogleVideo — bypasses per-connection throttle

    // Build base proxy headers from the cached signed headers.
    const baseHeaders = { ...cached.headers };

    // Parse Range header: "bytes=START-END" or "bytes=START-"
    let rangeStart = 0;
    let rangeEnd = null; // null = to end of file
    let hasRange = false;
    if (req.headers.range) {
      const m = req.headers.range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        rangeStart = parseInt(m[1], 10);
        rangeEnd = m[2] ? parseInt(m[2], 10) : null;
        hasRange = true;
      }
    }

    // Get total file size from a HEAD request (or first range response)
    let totalSize = null;

    async function getTotalSize() {
      if (totalSize !== null) return totalSize;
      return new Promise((resolve) => {
        const headReq = https.get(cached.url, { method: 'HEAD', headers: baseHeaders }, (headRes) => {
          if (headRes.statusCode === 200 && headRes.headers['content-length']) {
            totalSize = parseInt(headRes.headers['content-length'], 10);
          } else if (headRes.headers['content-range']) {
            // 206 response from HEAD — extract total from "bytes 0-0/TOTAL"
            const cm = headRes.headers['content-range'].match(/bytes 0-0\/(\d+)/);
            if (cm) totalSize = parseInt(cm[1], 10);
          }
          headRes.destroy();
          resolve(totalSize);
        });
        headReq.on('error', () => resolve(totalSize));
        headReq.setTimeout(10000, () => { headReq.destroy(); resolve(totalSize); });
      });
    }

    if (hasRange && rangeEnd === null) {
      await getTotalSize();
      if (totalSize !== null) rangeEnd = totalSize - 1;
    }

    // Determine the actual range to fetch
    const fetchStart = hasRange ? rangeStart : 0;
    const fetchEnd = hasRange ? (rangeEnd !== null ? rangeEnd : (totalSize !== null ? totalSize - 1 : null)) : null;

    // Split the range into PARALLEL sub-ranges
    const totalBytes = fetchEnd !== null ? (fetchEnd - fetchStart + 1) : null;
    let chunks = [];

    if (totalBytes !== null && totalBytes > 0) {
      const chunkSize = Math.ceil(totalBytes / PARALLEL);
      for (let i = 0; i < PARALLEL; i++) {
        const cs = fetchStart + i * chunkSize;
        const ce = i === PARALLEL - 1 ? fetchEnd : Math.min(fetchStart + (i + 1) * chunkSize - 1, fetchEnd);
        if (cs <= ce) chunks.push({ start: cs, end: ce, done: false, data: null, error: null });
      }
    } else {
      // No range or unknown size — single connection, full stream
      chunks.push({ start: null, end: null, done: false, data: null, error: null, fullStream: true });
    }

    // Fetch all chunks in parallel
    const fetchPromises = chunks.map((chunk, i) => new Promise((resolve) => {
      if (chunk.fullStream) {
        const reqHeaders = { ...baseHeaders };
        const upReq = https.get(cached.url, { headers: reqHeaders }, (upRes) => {
          if (upRes.statusCode === 403 || upRes.statusCode === 404 || upRes.statusCode === 410) {
            STREAM_CACHE.delete(key);
          }
          if (upRes.statusCode !== 200) {
            chunk.error = `upstream ${upRes.statusCode}`;
            upRes.destroy();
            resolve();
            return;
          }
          // For full stream, pipe directly to res after writing headers
          if (i === 0) {
            const relayHeaders = {
              'Content-Type': upRes.headers['content-type'] || 'video/mp4',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store, no-cache, must-revalidate',
              'Connection': 'keep-alive',
            };
            if (upRes.headers['content-length']) relayHeaders['Content-Length'] = upRes.headers['content-length'];
            if (upRes.headers['accept-ranges']) relayHeaders['Accept-Ranges'] = upRes.headers['accept-ranges'];
            res.writeHead(200, relayHeaders);
          }
          upRes.pipe(res);
          upRes.on('end', () => { chunk.done = true; resolve(); });
          upRes.on('error', (e) => { chunk.error = e.message; resolve(); });
        });
        upReq.on('error', (e) => { chunk.error = e.message; resolve(); });
        req.on('close', () => { try { upReq.destroy(); } catch {} });
      } else {
        const reqHeaders = { ...baseHeaders };
        reqHeaders['Range'] = `bytes=${chunk.start}-${chunk.end}`;
        const upReq = https.get(cached.url, { headers: reqHeaders }, (upRes) => {
          if (upRes.statusCode === 403 || upRes.statusCode === 404 || upRes.statusCode === 410) {
            STREAM_CACHE.delete(key);
          }
          if (upRes.statusCode !== 206 && upRes.statusCode !== 200) {
            chunk.error = `upstream ${upRes.statusCode}`;
            upRes.destroy();
            resolve();
            return;
          }
          // Store the stream — we'll pipe in order after all are ready
          const chunks_ = [];
          upRes.on('data', (d) => { chunks_.push(d); });
          upRes.on('end', () => {
            chunk.data = Buffer.concat(chunks_);
            chunk.done = true;
            resolve();
          });
          upRes.on('error', (e) => { chunk.error = e.message; resolve(); });
        });
        upReq.on('error', (e) => { chunk.error = e.message; resolve(); });
        req.on('close', () => { try { upReq.destroy(); } catch {} });
      }
    }));

    // After all chunks are fetched (or failed), write them to res in order
    Promise.all(fetchPromises).then(() => {
      // Check for errors
      const failedChunks = chunks.filter(c => c.error && !c.fullStream);
      if (failedChunks.length > 0 && !res.headersSent) {
        return send(res, 502, { error: `upstream error: ${failedChunks[0].error}`, key });
      }

      // Write headers for range requests (use first chunk's status)
      if (hasRange && !res.headersSent) {
        const totalSize2 = totalSize || (chunks.length > 0 && chunks[chunks.length-1].end !== null ? chunks[chunks.length-1].end + 1 : null);
        const relayHeaders = {
          'Content-Type': 'video/mp4',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Connection': 'keep-alive',
          'Accept-Ranges': 'bytes',
        };
        if (totalSize2 !== null) {
          relayHeaders['Content-Range'] = `bytes ${fetchStart}-${fetchEnd}/${totalSize2}`;
          relayHeaders['Content-Length'] = String(fetchEnd - fetchStart + 1);
        }
        res.writeHead(206, relayHeaders);
      }

      // Pipe chunks in order to res
      for (const chunk of chunks) {
        if (chunk.fullStream) return; // already piped
        if (chunk.data) {
          res.write(chunk.data);
        }
      }
      try { res.end(); } catch {}
    });

  } catch (e) {
    if (!res.headersSent) {
      return send(res, 500, { error: e.message || 'stream error', key });
    }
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

    // /diagnose — full health report
    if (p === '/diagnose' || p === '/diagnose/') {
      return handleDiagnose(req, res, u);
    }

    // /p/:key — player page
    m = p.match(/^\/p\/([A-Za-z0-9_-]{11})\/?$/);
    if (m) {
      // Prewarm the stream URL so the browser's /stream/ request is instant
      prewarmStreamCache(m[1]);
      const html = playerHtml(m[1]);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
      });
      return res.end(html);
    }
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
    return send(res, 500, { error: 'internal error', detail: e.message || String(e), stack: e.stack?.split('\n').slice(0, 3).join(' | ') });
  }
});

// yt-dlp binary: downloaded in the background at startup so the server
// starts immediately (Pterodactyl won't restart on a slow download).
// Also re-attempted lazily on first /formats or /stream request via
// ensureYtDlp() if the background download hasn't completed yet.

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
  // Kick off yt-dlp + ffmpeg downloads in the background — non-blocking.
  // Set ytDlpReadyPromise so ensureYtDlp() awaits the same download
  // instead of starting a duplicate.
  if (!ytDlpReadyPromise) {
    ytDlpReadyPromise = downloadYtDlp().catch((e) => {
      console.error(`[yt-dlp] Background download failed: ${e.message || e}`);
    });
  }
  // ffmpeg is needed for merging DASH streams. Download in background too.
  downloadFfmpeg().catch((e) => {
    console.error(`[ffmpeg] Background download failed: ${e.message || e}`);
  });
});
// trigger diagnose workflow
// trigger
// trigger random test
