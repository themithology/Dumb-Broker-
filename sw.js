// Service Worker — client-side YouTube resolution + media proxy.
//
// This SW runs in the browser. It is the ONLY component that talks to
// YouTube. The server never calls YouTube at all — it only resolves TMDB
// trailer keys. All InnerTube calls and media bytes flow through here,
// using the browser's residential IP (never blocked by YouTube's
// datacenter-IP bot gate).
//
// Approach (verified Dec 2026 by youFree-full-research + multiple
// independent projects):
//  - 2-hop: ANDROID /player → visitorData → VISIONOS /player → full
//    format list including HLS manifest (hlsManifestUrl).
//  - HLS manifest plays fully WITHOUT a PO token — this is the primary
//    path. DASH URLs 403 past ~1MB without PO token, so HLS is preferred.
//  - /gv opaque proxy (no-cors) pipes googlevideo bytes to media elements.
//    Must clamp ranges to ~8MB to prevent SW OOM on large streams.
//  - SW fetch bypasses CORS (SW is a proxy, not a page fetch).

const INNERTUBE_BASE = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const VISITOR_ID_URL = 'https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false';

// ANDROID client — hop 1, returns visitorData + basic formats.
const ANDROID_CLIENT = {
  clientName: 'ANDROID',
  clientVersion: '20.10.38',
  androidSdkVersion: 30,
  hl: 'en',
  timeZone: 'UTC',
  utcOffsetMinutes: 0,
};
const ANDROID_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip';

// VISIONOS client — hop 2, full unlocked formats + HLS manifest.
const VISIONOS_CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  osName: 'visionOS',
  osVersion: '1.3.0.21O771',
  hl: 'en',
};
const VISIONOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

// ---- Resolution: 2-hop ANDROID → VISIONOS ----

async function fetchVisitorData() {
  // Get a visitor ID from YouTube's visitor_id endpoint. VISIONOS
  // answers LOGIN_REQUIRED without one. This is the primary source.
  try {
    const r = await fetch(VISITOR_ID_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00' } } }),
    });
    if (r.ok) {
      const j = await r.json();
      if (j?.responseContext?.visitorData) return j.responseContext.visitorData;
    }
  } catch (e) {
    // fall through to ANDROID hop
  }
  return null;
}

async function resolve2hop(videoId) {
  // Try to get a visitor ID from the visitor_id endpoint first.
  // VISIONOS requires it — a made-up ID gets LOGIN_REQUIRED.
  let visitorData = await fetchVisitorData();

  // Hop 1: ANDROID — get visitorData + basic streaming data.
  const hop1 = await fetch(INNERTUBE_BASE, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': ANDROID_UA,
      'X-YouTube-Client-Name': '3',
      'X-YouTube-Client-Version': ANDROID_CLIENT.clientVersion,
    },
    body: JSON.stringify({
      context: { client: ANDROID_CLIENT },
      videoId,
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  });
  if (!hop1.ok) throw new Error(`hop1 HTTP ${hop1.status}`);
  const hop1Data = await hop1.json();

  // Use ANDROID's visitorData if the endpoint didn't provide one.
  if (!visitorData) {
    visitorData = hop1Data?.responseContext?.visitorData;
  }

  if (!visitorData) {
    // No visitorData at all — return ANDROID formats directly (1-hop fallback).
    return hop1Data.streamingData || null;
  }

  // Hop 2: VISIONOS with visitorData — full unlocked format list + HLS.
  const hop2 = await fetch(INNERTUBE_BASE, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': VISIONOS_UA,
      'X-YouTube-Client-Name': '101',
      'X-YouTube-Client-Version': VISIONOS_CLIENT.clientVersion,
      'X-Goog-Visitor-Id': visitorData,
      'Origin': 'https://www.youtube.com',
    },
    body: JSON.stringify({
      context: {
        client: { ...VISIONOS_CLIENT, visitorData },
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  });
  if (!hop2.ok) throw new Error(`hop2 HTTP ${hop2.status}`);
  const hop2Data = await hop2.json();

  // If VISIONOS returned LOGIN_REQUIRED, fall back to ANDROID formats.
  if (hop2Data?.playabilityStatus?.status !== 'OK' && !hop2Data?.streamingData) {
    return hop1Data.streamingData || null;
  }

  return hop2Data.streamingData || hop1Data.streamingData || null;
}

// Pick the best playable format for a <video> element.
function pickBestFormat(streamingData) {
  if (!streamingData) return null;

  const all = [
    ...(streamingData.adaptiveFormats || []),
    ...(streamingData.formats || []),
  ];

  // Prefer progressive (muxed) formats — single URL, audio+video.
  const progressive = all.filter(f => f.url && f.mimeType && f.mimeType.startsWith('video/'));
  if (progressive.length > 0) {
    // Prefer H.264 (avc1) for browser compatibility, then highest resolution.
    const h264 = progressive.filter(f => /avc1/.test(f.vcodec || ''));
    const pool = h264.length > 0 ? h264 : progressive;
    return pool.sort((a, b) => (b.height || 0) - (a.height || 0))[0];
  }

  // No progressive — pick best video-only adaptive + best audio.
  const videoOnly = all.filter(f => f.url && f.mimeType && f.mimeType.startsWith('video/'));
  const audioOnly = all.filter(f => f.url && f.mimeType && f.mimeType.startsWith('audio/'));
  const bestVideo = videoOnly.sort((a, b) => (b.height || 0) - (a.height || 0))[0] || null;
  const bestAudio = audioOnly.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null;

  if (bestVideo && bestAudio) {
    return { video: bestVideo, audio: bestAudio, isAdaptive: true };
  }
  return bestVideo || bestAudio || null;
}

// ---- SW fetch handler ----

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // /gv?u=<googlevideo_url> — opaque media proxy for HLS segments and DASH.
  // Fetches from googlevideo.com with no-cors (opaque response), forwards
  // the Range header, clamps to 8MB windows, and pipes bytes back.
  // This defeats CORS and keeps the googlevideo session alive.
  if (url.pathname.endsWith('/gv')) {
    const target = url.searchParams.get('u');
    if (!target) return;

    // Forward the Range header — <video> uses it for seeking and streaming.
    const rangeHeader = event.request.headers.get('Range');

    // Clamp the range window to 8MB to prevent SW OOM on large streams.
    const CLAMP = 8 * 1024 * 1024;
    let start = 0, end = null;
    if (rangeHeader) {
      const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
      if (m) {
        start = parseInt(m[1], 10);
        end = m[2] ? parseInt(m[2], 10) : null;
      }
    }
    const winEnd = Math.min(end ?? Infinity, start + CLAMP - 1);
    const clampedRange = `bytes=${start}-${winEnd}`;

    event.respondWith(
      fetch(target, {
        mode: 'no-cors',
        headers: {
          'User-Agent': VISIONOS_UA,
          'Range': clampedRange,
        },
      }).then((upstream) => {
        // Opaque response (status 0, no readable headers) — but body IS readable.
        // Create a proper Response with status 200/206 so hls.js and <video> can use it.
        const isRange = !!rangeHeader;
        const headers = {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
        };
        if (isRange) {
          headers['Content-Range'] = 'bytes ' + start + '-' + winEnd + '/' + (start + winEnd + 1);
          return new Response(upstream.body, { status: 206, statusText: 'Partial Content', headers });
        }
        return new Response(upstream.body, { status: 200, statusText: 'OK', headers });
      }).catch((e) => {
        return new Response(`Proxy error: ${e.message}`, { status: 502 });
      })
    );
    return;
  }

  // /yt-resolve?id=<video_id> — InnerTube resolution via 2-hop.
  // Returns HLS manifest URL (preferred — plays without PO token) plus
  // DASH format URLs (fallback — may 403 past ~1MB without PO token).
  if (url.pathname.endsWith('/yt-resolve')) {
    const videoId = url.searchParams.get('id');
    if (!videoId) return;

    event.respondWith(
      resolve2hop(videoId)
        .then((streamingData) => {
          if (!streamingData) {
            return new Response(JSON.stringify({ error: 'no streaming data', videoId }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          // Prefer HLS manifest — plays fully without PO token.
          const hlsManifestUrl = streamingData.hlsManifestUrl;

          // Also pick best DASH format as fallback.
          const format = pickBestFormat(streamingData);
          const origin = url.origin;
          const proxyUrl = (u) => `${origin}/gv?u=${encodeURIComponent(u)}`;

          let dashVideo = null, dashAudio = null, adaptive = false;
          if (format) {
            if (format.isAdaptive) {
              dashVideo = proxyUrl(format.video.url);
              dashAudio = proxyUrl(format.audio.url);
              adaptive = true;
            } else {
              dashVideo = proxyUrl(format.url);
            }
          }

          return new Response(JSON.stringify({
            hls: hlsManifestUrl ? proxyUrl(hlsManifestUrl) : null,
            video: dashVideo,
            audio: dashAudio,
            adaptive,
            hlsManifestUrl: hlsManifestUrl || null,
          }), {
            headers: { 'Content-Type': 'application/json' },
          });
        })
        .catch((e) => {
          return new Response(JSON.stringify({ error: e.message, videoId }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        })
    );
    return;
  }
});
