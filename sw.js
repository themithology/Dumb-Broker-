// Service Worker — client-side YouTube resolution + media proxy.
//
// This SW runs in the browser. It is the ONLY component that talks to
// YouTube. The server never calls YouTube at all — it only resolves TMDB
// trailer keys. All InnerTube calls and media bytes flow through here,
// using the browser's residential IP (never blocked by YouTube's
// datacenter-IP bot gate).
//
// Pattern verified by youFree-full-research (Nov 2026):
//  - SW fetch bypasses CORS (SW is a proxy, not a page fetch)
//  - Opaque (no-cors) piping through /gv keeps the googlevideo session alive
//  - 2-hop resolution: ANDROID → visitorData → VISIONOS → full format list

const INNERTUBE_BASE = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

// ANDROID client — hop 1, returns visitorData + basic formats.
const ANDROID_CLIENT = {
  clientName: 'ANDROID',
  clientVersion: '21.26.364',
  androidSdkVersion: 30,
  hl: 'en',
};
const ANDROID_UA = 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip';

// VISIONOS client — hop 2, full unlocked formats with visitorData.
const VISIONOS_CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  osName: 'visionOS',
  osVersion: '26.5.23O471',
};
const VISIONOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

// ---- Resolution: 2-hop ANDROID → VISIONOS ----

async function resolve2hop(videoId) {
  // Hop 1: ANDROID — get visitorData + basic streaming data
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
    }),
  });
  if (!hop1.ok) throw new Error(`hop1 HTTP ${hop1.status}`);
  const hop1Data = await hop1.json();
  const visitorData = hop1Data?.responseContext?.visitorData;

  if (!visitorData) {
    // No visitorData — return ANDROID formats directly (1-hop fallback)
    return hop1Data.streamingData || null;
  }

  // Hop 2: VISIONOS with visitorData — full unlocked format list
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

  // If VISIONOS returned LOGIN_REQUIRED, fall back to ANDROID formats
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

  // /gv?u=<googlevideo_url> — opaque media proxy.
  // Fetches from googlevideo.com with no-cors (opaque response), pipes
  // bytes straight back to the <video> element. This defeats CORS and
  // keeps the googlevideo session alive (same SW → same session).
  if (url.pathname.endsWith('/gv')) {
    const target = url.searchParams.get('u');
    if (!target) return;

    event.respondWith(
      fetch(target, {
        mode: 'no-cors',
        headers: {
          'User-Agent': VISIONOS_UA,
        },
      }).then((upstream) => {
        // Opaque response — pipe bytes straight through.
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: upstream.headers,
        });
      }).catch((e) => {
        return new Response(`Proxy error: ${e.message}`, { status: 502 });
      })
    );
    return;
  }

  // /yt-resolve?id=<video_id> — InnerTube resolution via 2-hop.
  // The SW makes the InnerTube call directly (SW fetch bypasses CORS),
  // then returns rewritten stream URLs pointing through /gv.
  if (url.pathname.endsWith('/yt-resolve')) {
    const videoId = url.searchParams.get('id');
    if (!videoId) return;

    event.respondWith(
      resolve2hop(videoId)
        .then((streamingData) => {
          const format = pickBestFormat(streamingData);
          if (!format) {
            return new Response(JSON.stringify({ error: 'no playable format', videoId }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          // Rewrite stream URLs through /gv proxy.
          const origin = url.origin;
          const proxyUrl = (u) => `${origin}/gv?u=${encodeURIComponent(u)}`;

          if (format.isAdaptive) {
            return new Response(JSON.stringify({
              video: proxyUrl(format.video.url),
              audio: proxyUrl(format.audio.url),
              adaptive: true,
              videoItag: format.video.itag,
              audioItag: format.audio.itag,
            }), {
              headers: { 'Content-Type': 'application/json' },
            });
          }

          return new Response(JSON.stringify({
            video: proxyUrl(format.url),
            audio: null,
            adaptive: false,
            itag: format.itag,
            width: format.width,
            height: format.height,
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
