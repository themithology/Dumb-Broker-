import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));

// Start a fake "Stremio subtitle addon" upstream that returns fixed subtitles.
function startMockUpstream() {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/subtitles/movie/tt1234567.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        subtitles: [
          { id: 'a1', url: 'https://example.com/a1.srt', lang: 'en', releaseName: 'BluRay.x264' },
          { id: 'a2', url: 'https://example.com/a2.srt', lang: 'fr', releaseName: 'WEB-DL' },
        ],
      }));
    } else if (req.url.startsWith('/subtitles/series/tt1234567:2:3.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        subtitles: [
          { id: 's1', url: 'https://example.com/s1.srt', lang: 'en', releaseName: '1080p' },
        ],
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// Start the real server with a fake TMDB API too, so id mapping is testable offline.
function startServer(env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let started = false;
    proc.stdout.on('data', (d) => {
      const s = d.toString();
      if (s.includes('listening') && !started) {
        started = true;
        const port = Number(env.PORT);
        resolve({ proc, port });
      }
    });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    proc.on('exit', (code) => {
      if (!started) reject(new Error(`server exited early with code ${code}`));
    });
    setTimeout(() => { if (!started) reject(new Error('server did not start in time')); }, 5000).unref();
  });
}

// Fake TMDB endpoint: external_ids, find, and /videos (trailer keys).
function startMockTmdb() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('/external_ids')) {
      return res.end(JSON.stringify({ imdb_id: 'tt1234567' }));
    }
    if (req.url.includes('/find')) {
      return res.end(JSON.stringify({ movie_results: [{ id: 550 }], tv_results: [] }));
    }
    if (req.url.includes('/videos')) {
      // Movie returns 2 YouTube trailers, series returns none.
      if (req.url.includes('/movie/')) {
        return res.end(JSON.stringify({
          results: [
            { id: 'v1', key: 'dQw4w9WgXcQ', site: 'YouTube', name: 'Official Trailer', type: 'Trailer', size: 1080, official: true },
            { id: 'v2', key: 'anotherKey123', site: 'YouTube', name: 'Teaser', type: 'Teaser', size: 720, official: false },
          ],
        }));
      }
      return res.end(JSON.stringify({ results: [] }));
    }
    return res.end(JSON.stringify({ imdb_id: 'tt1234567' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// Fake InnerTube endpoints: serves /visitor_id (JSON), /watch (HTML), and
// /player (JSON with streamingData pointing at a mock googlevideo host).
function startMockInnertube(googlevideoPort) {
  const server = http.createServer((req, res) => {
    // visitor_id JSON endpoint — primary visitorData source.
    if (req.url.includes('/visitor_id')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ responseContext: { visitorData: 'test-visitor-123' } }));
    }
    // Watch page — fallback HTML scrape source.
    if (req.url.startsWith('/watch')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<html><script>var ytcfg={};ytcfg.set({"visitorData":"test-visitor-123"});var ytInitialPlayerResponse={};ytInitialPlayerResponse.signatureTimestamp=20704;</script></html>`);
    }
    if (req.url.includes('/player')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const base = `http://127.0.0.1:${googlevideoPort}`;
      return res.end(JSON.stringify({
        playabilityStatus: { status: 'OK' },
        streamingData: {
          formats: [
            { itag: 18, url: `${base}/video-360.mp4`, mimeType: 'video/mp4; codecs="avc1.42001e, mp4a.40.2"', vcodec: 'avc1.42001e', acodec: 'mp4a.40.2', width: 640, height: 360, bitrate: 400000 },
          ],
          adaptiveFormats: [
            { itag: 137, url: `${base}/video-1080.mp4`, mimeType: 'video/mp4; codecs="avc1.640028"', vcodec: 'avc1.640028', acodec: 'none', width: 1920, height: 1080, bitrate: 8000000 },
            { itag: 140, url: `${base}/audio-140.m4a`, mimeType: 'audio/mp4; codecs="mp4a.40.2"', vcodec: 'none', acodec: 'mp4a.40.2', bitrate: 128000 },
            // SABR-only format (no url) — must be skipped, not fail the manifest.
            { itag: 999, mimeType: 'video/mp4', vcodec: 'avc1.640028', acodec: 'none', width: 1920, height: 1080 },
            // HLS playlist — must be excluded from MPD.
            { itag: 96, url: `${base}/hls/master.m3u8`, mimeType: 'application/x-mpegURL', vcodec: 'avc1.640028', acodec: 'mp4a.40.2' },
          ],
        },
      }));
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// Mock googlevideo host serving fake fMP4 bytes.
function startMockGooglevideo() {
  const server = http.createServer((req, res) => {
    const buf = Buffer.concat([
      Buffer.from('initsegment'),
      Buffer.from('moof'),
      Buffer.from('mediasegment-data'),
    ]);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': buf.length,
    });
    res.end(buf);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// ---- Subtitle tests (existing) ----

test('GET /health returns ok', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4101',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/health`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.version, 'string');
});

test('GET /m/:tmdbId returns normalized movie subtitles', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4102',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/m/550?langs=en`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.tmdb_id, '550');
  assert.equal(body.imdb_id, 'tt1234567');
  assert.equal(body.count, 1);
});

test('GET /d proxy rejects non-http and private hosts', async (t) => {
  const env = { PORT: '4104', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  let r = await fetch(`http://127.0.0.1:${srv.port}/d?u=file:///etc/passwd`);
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${srv.port}/d?u=http://127.0.0.1/secret`);
  assert.equal(r.status, 403);

  r = await fetch(`http://127.0.0.1:${srv.port}/d`);
  assert.equal(r.status, 400);
});

test('404 for unknown route', async (t) => {
  const env = { PORT: '4105', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/nope`);
  assert.equal(r.status, 404);
});

// ---- Trailer tests (new) ----

test('GET /p/:key serves a "just play" HTML player page', async (t) => {
  const env = { PORT: '4110', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/p/dQw4w9WgXcQ`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<video id="player"[^>]*>/, 'has raw video element');
  assert.doesNotMatch(html, /<video[^>]*controls/, 'video has no controls attribute');
  assert.match(html, /autoplay muted playsinline/, 'video autoplays for iframe embedding');
  assert.match(html, /object-fit:cover/, 'video covers container 100%');
  assert.match(html, /yt-resolve/, 'resolves streams via service worker');
  assert.match(html, /hls.min.js/, 'loads hls.js for HLS playback');
  assert.match(html, /sw.js/, 'registers service worker');
  assert.match(html, /<script/, 'has player script');
});

test('GET /hls.min.js serves the hls.js library', async (t) => {
  const env = { PORT: '4113', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/hls.min.js`);
  assert.equal(r.status, 200);
  const ct = r.headers.get('content-type');
  assert.match(ct, /javascript/, 'served as JavaScript');
  const body = await r.text();
  assert.ok(body.length > 1000, 'hls.js file is present');
});

test('GET /p/m/:id redirects to player page with resolved trailer key', async (t) => {
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4114',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: 'http://127.0.0.1:1',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/p/m/550`, { redirect: 'manual' });
  assert.equal(r.status, 302, 'redirects to player');
  assert.equal(r.headers.get('location'), '/p/dQw4w9WgXcQ', 'redirects to best trailer key');
});

test('GET /t/:id returns trailer list with player URLs', async (t) => {
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4111',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: 'http://127.0.0.1:1',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/t/550`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.count, 2, 'two trailers returned');
  assert.equal(body.best.key, 'dQw4w9WgXcQ', 'best = official trailer');
  assert.equal(body.best.site, 'youtube');
  assert.equal(body.stream_url, null, 'no server-side stream (client-side SW resolution)');
  assert.ok(body.player_url.includes('/p/dQw4w9WgXcQ'), 'player_url points at player page');
  assert.ok(body.stream_info.player_url.includes('/p/dQw4w9WgXcQ'), 'player_url points at player page');
  assert.equal(body.stream_info.embed_url, undefined, 'no embed_url (yt-dlp player only)');
  assert.equal(body.stream_info.client, null, 'no InnerTube client (server does not call YouTube)');
  assert.ok(Array.isArray(body.trailers));
});

test('GET /t/m/:id forces movie namespace only', async (t) => {
  const tmdb = await startMockTmdb();
  const seg = await startMockGooglevideo();
  const it = await startMockInnertube(seg.port);
  const env = {
    PORT: '4112',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: 'http://127.0.0.1:1',
    INNERTUBE_BASE_URL: `http://127.0.0.1:${it.port}/youtubei/v1/player`,
    VISITOR_ID_BASE_URL: `http://127.0.0.1:${it.port}/youtubei/v1/visitor_id`,
    WATCH_PAGE_URL: `http://127.0.0.1:${it.port}/watch?v=dQw4w9WgXcQ`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); tmdb.server.close(); seg.server.close(); it.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/t/m/550`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.count, 2, 'only movie trailers returned');
  assert.equal(body.trailers[0].kind, 'movie');
});

test('GET /t/s/:id forces series namespace — 404 when no trailers', async (t) => {
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4113',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: 'http://127.0.0.1:1',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); tmdb.server.close(); });

  // Mock returns empty series trailers — should be 404 but not a 500.
  const r = await fetch(`http://127.0.0.1:${srv.port}/t/s/550`);
  assert.equal(r.status, 404, 'series-only with no trailers returns 404');
  const body = await r.json();
  assert.equal(body.error, 'no trailers found');
});

test('GET /y/:key returns a DASH MPD manifest with proxied URLs', async (t) => {
  const seg = await startMockGooglevideo();
  const it = await startMockInnertube(seg.port);
  const env = {
    PORT: '4114',
    TMDB_API_KEY: 'test',
    UPSTREAM_BASE: 'http://127.0.0.1:1',
    INNERTUBE_BASE_URL: `http://127.0.0.1:${it.port}/youtubei/v1/player`,
    VISITOR_ID_BASE_URL: `http://127.0.0.1:${it.port}/youtubei/v1/visitor_id`,
    WATCH_PAGE_URL: `http://127.0.0.1:${it.port}/watch?v=dQw4w9WgXcQ`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); seg.server.close(); it.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/y/dQw4w9WgXcQ`);
  assert.equal(r.status, 200);
  const mpd = await r.text();
  assert.match(mpd, /<MPD/, 'valid MPD root');
  assert.match(mpd, /AdaptationSet/, 'has adaptation sets');
  assert.match(mpd, /Representation/, 'has representations');
  assert.match(mpd, /\/y\?u=/, 'segment URLs rewritten through proxy');
  // HLS/M3U8 formats must be excluded — dash.js cannot play HLS playlists
  assert.doesNotMatch(mpd, /m3u8/, 'HLS playlist URLs excluded from MPD');
  // SABR-only formats (no url) must not appear
  assert.doesNotMatch(mpd, /itag="999"/, 'SABR-only format excluded');
  // Both video and audio present
  assert.match(mpd, /avc1/, 'video codecs present');
  assert.match(mpd, /mp4a/, 'audio codecs present');
  assert.match(mpd, /id="video"/, 'video representation present');
  assert.match(mpd, /id="audio"/, 'audio representation present');
});

test('/y segment proxy blocks non-YouTube and private hosts', async (t) => {
  const env = { PORT: '4115', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  // private loopback
  let r = await fetch(`http://127.0.0.1:${srv.port}/y?u=http://127.0.0.1/seg.mp4`);
  assert.equal(r.status, 403);

  // non-YouTube host
  r = await fetch(`http://127.0.0.1:${srv.port}/y?u=https://evil.com/seg.mp4`);
  assert.equal(r.status, 403);

  // missing param
  r = await fetch(`http://127.0.0.1:${srv.port}/y`);
  assert.equal(r.status, 400);
});

test('/y segment proxy only allows YouTube/GoogleVideo hostnames', async (t) => {
  const env = { PORT: '4116', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  // googlevideo.com allowed (even if it fails to connect — guard passes)
  const r = await fetch(`http://127.0.0.1:${srv.port}/y?u=https://rr1.googlevideo.com/video.mp4`);
  assert.notEqual(r.status, 403, 'googlevideo.com passes SSRF guard');

  // evil.com blocked
  const r2 = await fetch(`http://127.0.0.1:${srv.port}/y?u=https://evil.com/seg.mp4`);
  assert.equal(r2.status, 403, 'evil.com blocked');
});
