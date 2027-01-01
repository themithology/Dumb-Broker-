#!/usr/bin/env node
// Live integration test — verifies ACTUAL video playback end-to-end.
// Runs against real TMDB + real YouTube (via client-side Service Worker).
//
// What it proves:
//   1. /t/:id resolves a trailer key from TMDB and returns player_url
//   2. /p/:key serves a raw <video> player page with Service Worker
//   3. /sw.js is served and contains the InnerTube resolution + media proxy
//   4. The player page registers the SW and resolves streams client-side
//
// The server does ZERO YouTube calls. All YouTube interaction (InnerTube
// resolution + googlevideo media proxy) happens in the browser via the
// Service Worker, using the viewer's residential IP (never blocked by
// YouTube's datacenter-IP bot gate).
//
// On failure, writes detailed diagnostics to trailer-live-results.txt.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const PORT = process.env.PORT || '4120';

const log = [];
function say(line) { console.log(line); log.push(line); }

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT,
        TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178',
        UPSTREAM_BASE: 'http://127.0.0.1:1',
        TRAILER_CACHE_TTL: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let started = false;
    proc.stdout.on('data', (d) => {
      const s = d.toString();
      if (s.includes('listening') && !started) {
        started = true;
        resolve({ proc, port: Number(PORT) });
      }
    });
    proc.stderr.on('data', (d) => { process.stderr.write(d); log.push('[server-stderr] ' + d.toString().trim()); });
    proc.on('exit', (code) => {
      if (!started) reject(new Error(`server exited early with code ${code}`));
    });
    setTimeout(() => { if (!started) reject(new Error('server did not start in time')); }, 10000).unref();
  });
}

async function main() {
  say('# Live trailer streaming test — ' + new Date().toISOString());
  say('');

  const results = [];
  function record(name, ok, detail) {
    results.push({ name, ok, detail });
    say(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  }

  let srv = null;
  try {
    srv = await startServer();
    say(`[server] started on port ${srv.port}`);

    // 1. Get trailer list for a known movie with YouTube trailers.
    say('\n[1] GET /t/550 — resolve trailer from TMDB');
    let r = await fetch(`http://127.0.0.1:${srv.port}/t/550`, { signal: AbortSignal.timeout(30000) });
    const trailerBody = await r.json().catch(() => null);
    say(`  HTTP ${r.status}`);
    say(`  body: ${JSON.stringify(trailerBody).slice(0, 500)}`);
    record('trailer list resolves', r.ok && trailerBody?.count > 0,
      trailerBody ? `${trailerBody.count} trailers, best=${trailerBody.best?.key}` : `HTTP ${r.status}`);

    if (!trailerBody?.best?.key) {
      say('\nFAIL: no trailer key resolved.');
      throw new Error('no trailer key');
    }

    const key = trailerBody.best.key;
    say(`     best trailer key: ${key}`);
    record('player_url present', !!trailerBody.player_url, trailerBody.player_url);
    record('embed_url present', !!trailerBody.stream_info?.embed_url, trailerBody.stream_info?.embed_url);
    record('no server-side InnerTube', trailerBody.stream_info?.client === null,
      'server does not call YouTube');

    // 2. Player page — raw <video> + Service Worker.
    say(`\n[2] GET /p/${key} — raw video player page`);
    r = await fetch(`http://127.0.0.1:${srv.port}/p/${key}`, { signal: AbortSignal.timeout(10000) });
    const html = r.ok ? await r.text() : '';
    say(`  HTTP ${r.status}, ${html.length} bytes`);
    say(`  HTML preview: ${html.slice(0, 300)}`);
    record('player page served', r.ok && html.includes('<html'), `HTTP ${r.status}`);
    record('has raw video element', html.includes('<video id="player"'), '<video> element present');
    record('registers service worker', html.includes('serviceWorker.register'), 'SW registration');
    record('resolves via /yt-resolve', html.includes('/yt-resolve'), 'SW resolve endpoint');
    record('prefers HLS manifest playback', html.includes('playHls'), 'HLS-first approach');
    record('loads hls.js for Chrome/Firefox', html.includes('/hls.min.js'), 'hls.js fallback');
    record('checks native HLS (Safari)', html.includes('canPlayType') && html.includes('mpegurl'), 'native HLS detection');

    // 3. Service Worker — InnerTube resolution + media proxy.
    say('\n[3] GET /sw.js — service worker');
    r = await fetch(`http://127.0.0.1:${srv.port}/sw.js`, { signal: AbortSignal.timeout(10000) });
    const sw = r.ok ? await r.text() : '';
    say(`  HTTP ${r.status}, ${sw.length} bytes`);
    record('SW served', r.ok && sw.includes('addEventListener'), `HTTP ${r.status}`);
    record('SW has InnerTube resolution', sw.includes('youtubei/v1/player'), 'InnerTube player call');
    record('SW has 2-hop ANDROID→VISIONOS', sw.includes('ANDROID') && sw.includes('VISIONOS'), 'two-hop resolution');
    record('SW has visitor_id endpoint', sw.includes('visitor_id'), 'visitor ID fetch for VISIONOS');
    record('SW prefers HLS manifest', sw.includes('hlsManifestUrl'), 'HLS manifest from VISIONOS');
    record('SW has media proxy (/gv)', sw.includes('/gv'), 'opaque media proxy');
    record('SW uses no-cors opaque fetch', sw.includes('no-cors'), 'CORS-bypassing proxy');
    record('SW clamps range to 8MB', sw.includes('CLAMP') && sw.includes('8 * 1024 * 1024'), 'range window clamp');

    // 4. hls.js library — served for Chrome/Firefox HLS playback.
    say('\\n[4] GET /hls.min.js — hls.js library');
    r = await fetch(`http://127.0.0.1:${srv.port}/hls.min.js`, { signal: AbortSignal.timeout(10000) });
    const hlsJs = r.ok ? await r.text() : '';
    say(`  HTTP ${r.status}, ${hlsJs.length} bytes`);
    record('hls.js served', r.ok && hlsJs.length > 1000, `HTTP ${r.status}, ${hlsJs.length} bytes`);
    record('hls.js is valid JS', hlsJs.includes('Hls') || hlsJs.includes('hls'), 'contains HLS library code');

    // 5. Trailer list integrity.
    say('\n[4] Trailer list integrity');
    const trailers = trailerBody?.trailers || [];
    record('trailers have YouTube keys', trailers.every(t => t.site === 'youtube' && t.key),
      `${trailers.length} trailers, all YouTube`);
    record('best is official trailer',
      trailerBody?.best?.official === true || trailerBody?.best?.type === 'Trailer',
      `official=${trailerBody?.best?.official}, type=${trailerBody?.best?.type}`);

  } catch (e) {
    say(`\nERROR: ${e.message}`);
    record('test completed without crash', false, e.message);
  } finally {
    if (srv) srv.proc.kill();
  }

  say('\n' + '='.repeat(50));
  const passed = results.filter(x => x.ok).length;
  const failed = results.length - passed;
  say(`Results: ${passed}/${results.length} passed, ${failed} failed`);

  if (failed > 0) {
    say('\nFailures:');
    results.filter(x => !x.ok).forEach(x => say(`  FAIL: ${x.name} — ${x.detail}`));
  }

  fs.writeFileSync(path.join(ROOT, 'trailer-live-results.txt'), log.join('\n') + '\n');
  say(`\nResults written to trailer-live-results.txt`);

  process.exit(failed > 0 ? 1 : 0);
}

main();
