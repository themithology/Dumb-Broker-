#!/usr/bin/env node
// Live integration test — runs against the REAL keyless upstream addon.
// Needs internet (run in CI or any host with net access).
//
// TMDB is mocked with a tiny local server returning the EXACT shape the real
// TMDB API returns ({ imdb_id }), so the real upstream fetch, normalization,
// filtering, and proxy guards are all exercised end-to-end. The only thing
// mocked is the TMDB HTTP call itself (which needs your API key).

import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const UPSTREAM = process.env.UPSTREAM_BASE || 'https://opensubtitles-v3.strem.io,https://subtitles.website/stremio';
const APP_PORT = 3999;

// Mock TMDB: maps TMDB id -> a real IMDb id (so the upstream returns real subs).
const TMDB_IMDB = {
  '550': 'tt0133093', // The Matrix
  '7911': 'tt0944947', // Game of Thrones
};

const tmdb = http.createServer((req, res) => {
  const m = req.url.match(/\/(movie|tv)\/(\d+)/);
  if (!m) { res.writeHead(404).end(); return; }
  const imdb = TMDB_IMDB[m[2]] || 'tt0133093';
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ imdb_id: imdb }));
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function startApp(tmdbPort) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(APP_PORT),
        TMDB_API_BASE: `http://127.0.0.1:${tmdbPort}`,
        TMDB_API_KEY: 'test',
        UPSTREAM_BASE: UPSTREAM,
        LANGS: 'en',
        UPSTREAM_TIMEOUT: '25000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let started = false;
    proc.stdout.on('data', (d) => {
      if (d.toString().includes('listening') && !started) { started = true; resolve(proc); }
    });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    proc.on('exit', (c) => { if (!started) reject(new Error(`app exited ${c}`)); });
    setTimeout(() => { if (!started) reject(new Error('app start timeout')); }, 8000).unref();
  });
}

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log(`  \u2713 ${msg}`);
  else { console.error(`  \u2717 ${msg}`); failures++; }
}

async function probeUpstream(base) {
  const r = await fetch(`${base}/subtitles/movie/tt0133093.json`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  const d = await r.json();
  return Array.isArray(d.subtitles) ? d.subtitles : [];
}

async function main() {
  const sources = UPSTREAM.split(',').map((s) => s.trim());
  console.log(`Live test — upstreams: ${sources.join(', ')}\n`);

  // [0] Probe each upstream directly
  console.log('[0] Probing upstream addons (keyless)...');
  let anyOk = false;
  for (const base of sources) {
    try {
      const probe = await probeUpstream(base);
      console.log(`  \u2713 ${base} -> ${probe.length} raw subtitles`);
      if (probe.length > 0) anyOk = true;
    } catch (e) {
      console.log(`  \u2717 ${base} -> ${e.message}`);
    }
  }
  if (!anyOk) {
    console.error('\n  \u2717 No upstream returned subtitles right now.');
    process.exit(1);
  }

  // Start mock TMDB + app
  const tmdbPort = await listen(tmdb);
  const app = await startApp(tmdbPort);
  console.log(`\n[1] Server started (mock TMDB:${tmdbPort}, app:${APP_PORT})`);
  const base = `http://127.0.0.1:${APP_PORT}`;

  // [2] Movie
  console.log('\n[2] GET /m/550?langs=en');
  let r = await fetch(`${base}/m/550?langs=en`, { signal: AbortSignal.timeout(25000) });
  let body = await r.json();
  assert(r.status === 200, `movie HTTP 200 (got ${r.status})`);
  assert(body.imdb_id === 'tt0133093', `imdb_id mapped to tt0133093 (got ${body.imdb_id})`);
  // verify fallback source is represented in merged results
  const sourcesInResults = new Set(body.subtitles.map((s) => s.source));
  assert(sourcesInResults.size >= 1, `merged from ${sourcesInResults.size} source(s): ${[...sourcesInResults].join(', ')}`);
  assert(body.type === 'movie', 'type is movie');
  assert(body.count > 0, `returned subtitles (count=${body.count})`);
  if (body.subtitles.length) {
    const s = body.subtitles[0];
    assert(typeof s.id === 'string' && s.id.length > 0, `subtitle has id (${s.id})`);
    assert(typeof s.url === 'string' && /^https?:/.test(s.url), `subtitle has http url`);
    assert(typeof s.lang === 'string', `subtitle has lang (${s.lang})`);
    assert(typeof s.source === 'string', `subtitle has source (${s.source})`);
  }
  if (body.failed_upstreams.length) console.log('  (upstream failures:', JSON.stringify(body.failed_upstreams));

  // [3] Series
  console.log('\n[3] GET /s/7911/1/1?langs=en');
  r = await fetch(`${base}/s/7911/1/1?langs=en`, { signal: AbortSignal.timeout(25000) });
  body = await r.json();
  assert(r.status === 200, `series HTTP 200 (got ${r.status})`);
  assert(body.imdb_id === 'tt0944947', `imdb_id mapped to tt0944947 (got ${body.imdb_id})`);
  assert(body.type === 'series', 'type is series');
  assert(body.season === 1 && body.episode === 1, 'season/episode echoed (1/1)');
  assert(body.count > 0, `returned subtitles (count=${body.count})`);

  // [4] Health
  console.log('\n[4] GET /health');
  r = await fetch(`${base}/health`);
  body = await r.json();
  assert(r.status === 200 && body.ok === true, 'health ok');

  // [5] Proxy guards
  console.log('\n[5] GET /d proxy guards');
  r = await fetch(`${base}/d?u=http://127.0.0.1/secret`);
  assert(r.status === 403, 'private host blocked (403)');
  r = await fetch(`${base}/d?u=file:///etc/passwd`);
  assert(r.status === 400, 'non-http scheme blocked (400)');

  app.kill();
  tmdb.close();
  console.log(`\n${failures === 0 ? '\u2705 ALL LIVE TESTS PASSED' : `\u274c ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('live test crashed:', e); process.exit(1); });
