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

// A fake TMDB endpoint: returns imdb_id for external_ids and a movie result for /find.
function startMockTmdb() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('/external_ids')) {
      return res.end(JSON.stringify({ imdb_id: 'tt1234567' }));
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
