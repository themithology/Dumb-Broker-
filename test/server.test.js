import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync, chmodSync } from 'node:fs';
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
    // Disable auto-provisioning in tests — trailers are mocked.
    const testEnv = { AUTO_PROVISION: '0', ...env };
    const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, ...testEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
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

// A fake TMDB endpoint: returns imdb_id for external_ids, trailer results for
// /videos, and a movie result for /find (so IMDb-id trailer resolution works).
function startMockTmdb() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('/external_ids')) {
      return res.end(JSON.stringify({ imdb_id: 'tt1234567' }));
    }
    if (req.url.includes('/videos')) {
      // Only movies have trailers in this mock (series returns empty), so a
      // TMDB id tried as both movie+series yields exactly 2 trailers.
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
    if (req.url.includes('/find')) {
      return res.end(JSON.stringify({ movie_results: [{ id: 550 }], tv_results: [] }));
    }
    return res.end(JSON.stringify({ imdb_id: 'tt1234567' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// A fake yt-dlp executable: outputs JSON with adaptive formats pointing at a
// mock googlevideo segment host. The server spawns this as `yt-dlp -J ...`.
async function writeFakeYtDlp(segPort) {
  const file = path.join(ROOT, 'test', 'fake-yt-dlp.sh');
  // When -o is passed (download mode), write a fake MP4 file and exit 0.
  // Otherwise (extraction mode with -J), output JSON format list.
  const script = `#!/bin/sh
case "\$*" in
  *-o*)
    # Download mode: find the arg after -o and write a fake MP4.
    prev=""
    for arg in "\$@"; do
      if [ "\$prev" = "-o" ]; then
        printf 'ftypisomfakevideodata' > "\$arg"
        exit 0
      fi
      prev="\$arg"
    done
    ;;
esac
cat <<EOF
{"formats":[
{"itag":"137","url":"http://127.0.0.1:${segPort}/video-1080.mp4","vcodec":"avc1.640028","acodec":"none","width":1920,"height":1080,"vbr":8000000,"ext":"mp4"},
{"itag":"136","url":"http://127.0.0.1:${segPort}/video-720.mp4","vcodec":"avc1.4d401f","acodec":"none","width":1280,"height":720,"vbr":4000000,"ext":"mp4"},
{"itag":"140","url":"http://127.0.0.1:${segPort}/audio-140.mp4","vcodec":"none","acodec":"mp4a.40.2","abr":128000,"ext":"m4a"},
{"itag":"96","url":"http://127.0.0.1:${segPort}/hls/master.m3u8","vcodec":"avc1.640028","acodec":"mp4a.40.2","ext":"m3u8"},
{"itag":"97","url":"http://127.0.0.1:${segPort}/hls/hls_playlist/1080/index.m3u8","vcodec":"avc1.640028","acodec":"mp4a.40.2","ext":"m3u8"}
]}
EOF
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

// A mock googlevideo host serving fake fMP4 bytes (with a 'moof' box so the
// init-length probe finds a boundary). Listens on a real port.
function startMockSegment() {
  const server = http.createServer((req, res) => {
    const buf = Buffer.concat([
      Buffer.from('initsegment'),
      Buffer.from('moof'),
      Buffer.from('mediasegment-data'),
    ]);
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
    res.end(buf);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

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
  assert.equal(typeof body.node, 'string');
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
  assert.equal(body.type, 'movie');
  assert.equal(body.count, 1);
  assert.deepEqual(body.subtitles, [{
    id: '127:a1',
    url: 'https://example.com/a1.srt',
    lang: 'en',
    release: 'BluRay.x264',
    fileName: '',
    source: '127',
  }]);
});

test('GET /s/:tmdbId/:s/:e returns episode subtitles', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4103',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
    LANGS: 'en',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/s/7911/2/3`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.imdb_id, 'tt1234567');
  assert.equal(body.type, 'series');
  assert.equal(body.season, 2);
  assert.equal(body.episode, 3);
  assert.equal(body.subtitles[0].url, 'https://example.com/s1.srt');
});

test('GET /m/:imdbId accepts an IMDb id directly (no TMDB call)', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4107',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); });

  // tt1234567 is the IMDb id the mock upstream expects.
  const r = await fetch(`http://127.0.0.1:${srv.port}/m/tt1234567?langs=en`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.input_id, 'tt1234567');
  assert.equal(body.imdb_id, 'tt1234567');
  assert.equal(body.tmdb_id, null, 'tmdb_id is null for IMDb input');
  assert.equal(body.count, 1);
  assert.equal(body.subtitles[0].url, 'https://example.com/a1.srt');
});

test('?raw=1 bypasses cleaning and returns everything', async (t) => {
  // Mock upstream returning 7 English + 3 French subtitles.
  const up = http.createServer((req, res) => {
    if (req.url.startsWith('/subtitles/movie/tt1234567.json')) {
      const subs = [];
      for (let i = 0; i < 7; i++) subs.push({ id: `en${i}`, url: `https://example.com/en${i}.srt`, lang: 'en', releaseName: `EN${i}` });
      for (let i = 0; i < 3; i++) subs.push({ id: `fr${i}`, url: `https://example.com/fr${i}.srt`, lang: 'fr', releaseName: `FR${i}` });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ subtitles: subs }));
    } else {
      res.writeHead(404).end();
    }
  });
  const upPort = await new Promise((r) => up.listen(0, '127.0.0.1', () => r(up.address().port)));
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4108',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${upPort}`,
    LANGS: 'en,fr',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.close(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/m/550?langs=en,fr&raw=1`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.raw_count, 10);
  assert.equal(body.count, 10, '?raw=1 returns all 10 without cleaning');
  const enCount = body.subtitles.filter((s) => s.lang === 'en').length;
  assert.equal(enCount, 7, 'all 7 English kept with ?raw=1');
});

test('default returns ALL languages when no LANGS or ?langs is set', async (t) => {
  // Mock upstream returning English + French subtitles.
  const up = http.createServer((req, res) => {
    if (req.url.startsWith('/subtitles/movie/tt1234567.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        subtitles: [
          { id: 'a1', url: 'https://example.com/a1.srt', lang: 'en', releaseName: 'BluRay' },
          { id: 'a2', url: 'https://example.com/a2.srt', lang: 'fr', releaseName: 'WEB-DL' },
        ],
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  const upPort = await new Promise((r) => up.listen(0, '127.0.0.1', () => r(up.address().port)));
  const tmdb = await startMockTmdb();
  // No LANGS set -> default should return all languages.
  const env = {
    PORT: '4109',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${upPort}`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.close(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/m/550`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.count, 2, 'both English and French returned by default');
  const langs = body.subtitles.map((s) => s.lang).sort();
  assert.deepEqual(langs, ['en', 'fr']);
});

test('cleaning keeps only top 5 per language and reports raw_count', async (t) => {
  // Mock upstream returning 7 English + 3 French subtitles.
  const up = http.createServer((req, res) => {
    if (req.url.startsWith('/subtitles/movie/tt1234567.json')) {
      const subs = [];
      for (let i = 0; i < 7; i++) subs.push({ id: `en${i}`, url: `https://example.com/en${i}.srt`, lang: 'en', releaseName: `EN${i}` });
      for (let i = 0; i < 3; i++) subs.push({ id: `fr${i}`, url: `https://example.com/fr${i}.srt`, lang: 'fr', releaseName: `FR${i}` });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ subtitles: subs }));
    } else {
      res.writeHead(404).end();
    }
  });
  const upPort = await new Promise((r) => up.listen(0, '127.0.0.1', () => r(up.address().port)));
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4106',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${upPort}`,
    LANGS: 'en,fr',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.close(); tmdb.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/m/550?langs=en,fr`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.raw_count, 10, 'raw_count is the full merged count');
  assert.equal(body.count, 8, '5 en + 3 fr = 8 after cleaning');
  assert.equal(body.per_lang_limit, 5, 'per_lang_limit reported');
  const enCount = body.subtitles.filter((s) => s.lang === 'en').length;
  const frCount = body.subtitles.filter((s) => s.lang === 'fr').length;
  assert.equal(enCount, 5, 'only 5 English kept');
  assert.equal(frCount, 3, 'all 3 French kept (under the cap)');
});

test('GET /d proxy rejects non-http and private hosts', async (t) => {
  const env = { PORT: '4104', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  // file:// scheme
  let r = await fetch(`http://127.0.0.1:${srv.port}/d?u=file:///etc/passwd`);
  assert.equal(r.status, 400);

  // private loopback
  r = await fetch(`http://127.0.0.1:${srv.port}/d?u=http://127.0.0.1/secret`);
  assert.equal(r.status, 403);

  // missing param
  r = await fetch(`http://127.0.0.1:${srv.port}/d`);
  assert.equal(r.status, 400);
});

test('404 for unknown route and missing TMDB id', async (t) => {
  const env = { PORT: '4105', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  let r = await fetch(`http://127.0.0.1:${srv.port}/nope`);
  assert.equal(r.status, 404);
});

test('GET /t/:id returns trailer JSON with stream + player URLs', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const seg = await startMockSegment();
  const ytDlpPath = await writeFakeYtDlp(seg.port);
  const env = {
    PORT: '4110',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
    YTDLP_PATH: ytDlpPath,
    POT_PROVIDER_URL: '',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); seg.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/t/550`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.count, 2, 'two trailers returned');
  assert.equal(body.best.key, 'dQw4w9WgXcQ', 'best = official trailer');
  assert.equal(body.best.site, 'youtube');
  assert.ok(body.stream_url.includes('/y/dQw4w9WgXcQ'), 'stream_url points at DASH manifest');
  assert.ok(body.player_url.includes('/p/550'), 'player_url points at player page');
  assert.ok(Array.isArray(body.trailers));
});

test('GET /t/m/:id forces movie namespace only', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const seg = await startMockSegment();
  const ytDlpPath = await writeFakeYtDlp(seg.port);
  const env = {
    PORT: '4111',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
    YTDLP_PATH: ytDlpPath,
    POT_PROVIDER_URL: '',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); seg.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/t/m/550`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.kind_filter, 'movie');
  assert.equal(body.kind, 'movie', 'returned kind is movie');
  assert.equal(body.count, 2, 'only movie trailers returned');
  assert.ok(body.player_url.includes('/p/550/m'), 'player_url has /m suffix');
});

test('GET /t/s/:id forces series namespace only', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const env = {
    PORT: '4113',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); });

  // Mock returns empty series trailers — should be 404 but not a 500.
  const r = await fetch(`http://127.0.0.1:${srv.port}/t/s/550`);
  assert.equal(r.status, 404, 'series-only with no trailers returns 404');
  const body = await r.json();
  assert.equal(body.error, 'no trailers found');
});

test('GET /p/m/:id and /p/s/:id serve player pages with kind filter', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const seg = await startMockSegment();
  const ytDlpPath = await writeFakeYtDlp(seg.port);
  const env = {
    PORT: '4114',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
    YTDLP_PATH: ytDlpPath,
    POT_PROVIDER_URL: '',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); seg.server.close(); });

  // /p/m/550 — movie has trailers, should serve HTML
  const r1 = await fetch(`http://127.0.0.1:${srv.port}/p/m/550`);
  assert.equal(r1.status, 200);
  const html1 = await r1.text();
  assert.match(html1, /dQw4w9WgXcQ/, 'movie player embeds the YouTube key');

  // /p/s/550 — series has no trailers in mock, should 404
  const r2 = await fetch(`http://127.0.0.1:${srv.port}/p/s/550`);
  assert.equal(r2.status, 404, 'series-only player returns 404 when no trailers');
});

test('GET /p/:id serves a "just play" HTML player page', async (t) => {
  const up = await startMockUpstream();
  const tmdb = await startMockTmdb();
  const seg = await startMockSegment();
  const ytDlpPath = await writeFakeYtDlp(seg.port);
  const env = {
    PORT: '4115',
    TMDB_API_KEY: 'test',
    TMDB_API_BASE: `http://127.0.0.1:${tmdb.port}`,
    UPSTREAM_BASE: `http://127.0.0.1:${up.port}`,
    YTDLP_PATH: ytDlpPath,
    POT_PROVIDER_URL: '',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); up.server.close(); tmdb.server.close(); seg.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/p/550`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /video id="v"/, 'has a raw video element');
  assert.match(html, /dQw4w9WgXcQ/, 'references the YouTube key in the video src');
  assert.match(html, /src="\/stream\//, 'video src points at /stream/:key');
  assert.match(html, /\/state\?key=/, 'polls mute state');
});

test('GET /y/:key returns a DASH MPD manifest with proxied URLs', async (t) => {
  const seg = await startMockSegment();
  const ytDlpPath = await writeFakeYtDlp(seg.port);
  const env = {
    PORT: '4112',
    TMDB_API_KEY: 'test',
    YTDLP_PATH: ytDlpPath,
    POT_PROVIDER_URL: '',
    UPSTREAM_BASE: 'http://127.0.0.1:1',
  };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); seg.server.close(); });

  const r = await fetch(`http://127.0.0.1:${srv.port}/y/dQw4w9WgXcQ`);
  assert.equal(r.status, 200);
  const mpd = await r.text();
  assert.match(mpd, /<MPD/, 'valid MPD root');
  assert.match(mpd, /AdaptationSet/, 'has adaptation sets');
  assert.match(mpd, /Representation/, 'has representations');
  assert.match(mpd, /\/y\?u=/, 'segment URLs rewritten through proxy');
  // HLS/M3U8 formats must be excluded — dash.js cannot play HLS playlists
  assert.doesNotMatch(mpd, /\.m3u8/, 'HLS playlist URLs excluded from MPD');
  assert.doesNotMatch(mpd, /hls_playlist/, 'hls_playlist URLs excluded from MPD');
  // video and audio both present (using yt-dlp's vcodec/acodec)
  assert.match(mpd, /avc1/, 'video codecs present');
  assert.match(mpd, /mp4a/, 'audio codecs present');
});

test('POST /mute + POST /unmute + GET /state control mute via host site', async (t) => {
  const env = { PORT: '4113', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
  const srv = await startServer(env);
  t.after(() => { srv.proc.kill(); });

  // default state is muted (so autoplay is allowed)
  let r = await fetch(`http://127.0.0.1:${srv.port}/state?key=abc`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { key: 'abc', muted: true });

  // host site POSTs to unmute
  r = await fetch(`http://127.0.0.1:${srv.port}/unmute?key=abc`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, key: 'abc', muted: false });

  r = await fetch(`http://127.0.0.1:${srv.port}/state?key=abc`);
  assert.deepEqual(await r.json(), { key: 'abc', muted: false });

  // host site POSTs to mute again
  r = await fetch(`http://127.0.0.1:${srv.port}/mute?key=abc`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, key: 'abc', muted: true });

  // missing key -> 400
  r = await fetch(`http://127.0.0.1:${srv.port}/mute`, { method: 'POST' });
  assert.equal(r.status, 400);
});

test('/y segment proxy blocks non-YouTube and private hosts', async (t) => {
  const env = { PORT: '4114', TMDB_API_KEY: 'test', UPSTREAM_BASE: 'http://127.0.0.1:1' };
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
