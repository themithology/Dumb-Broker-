#!/usr/bin/env node
// Live integration test — verifies ACTUAL video playback end-to-end.
// Runs against real YouTube (VISIONOS InnerTube client) and real TMDB.
//
// What it proves:
//   1. /t/:id resolves a trailer key from TMDB and InnerTube returns streams
//   2. /y/:key serves a valid DASH MPD manifest with proxied segment URLs
//   3. /y?u= serves actual video bytes (fMP4 init segment) through the proxy
//   4. Range requests work (206 Partial Content) — video is seekable
//
// This is the "videos actually play" test. If YouTube blocks the runner IP,
// the VISIONOS client is the current best-effort approach (as of Dec 2026).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';

const ROOT = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const PORT = process.env.PORT || '4120';

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT,
        TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178',
        UPSTREAM_BASE: 'http://127.0.0.1:1', // not needed for trailer test
        TRAILER_CACHE_TTL: '0', // no caching — force fresh resolution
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
    proc.stderr.on('data', (d) => process.stderr.write(d));
    proc.on('exit', (code) => {
      if (!started) reject(new Error(`server exited early with code ${code}`));
    });
    setTimeout(() => { if (!started) reject(new Error('server did not start in time')); }, 10000).unref();
  });
}

function stop(proc) {
  if (proc) proc.kill();
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  console.log('Live trailer streaming test\n');
  const srv = await startServer();

  try {
    // 1. Get trailer list for a known movie with YouTube trailers.
    //    TMDB 550 = Fight Club (has official YouTube trailers).
    console.log('[1] GET /t/550 — resolve trailer from TMDB + InnerTube');
    let r = await fetch(`http://127.0.0.1:${srv.port}/t/550`, { signal: AbortSignal.timeout(30000) });
    if (r.status === 404) {
      // Try an IMDb id directly.
      r = await fetch(`http://127.0.0.1:${srv.port}/t/tt0137523`, { signal: AbortSignal.timeout(30000) });
    }
    const trailerBody = await r.json().catch(() => null);
    record('trailer list resolves', r.ok && trailerBody?.count > 0,
      trailerBody ? `${trailerBody.count} trailers, best=${trailerBody.best?.key}` : `HTTP ${r.status}`);

    if (!trailerBody?.best?.key) {
      console.log('\nFAIL: no trailer key resolved. Check TMDB key / YouTube access.');
      results.forEach(x => { if (!x.ok) console.log(`  FAIL: ${x.name} — ${x.detail}`); });
      stop(srv.proc);
      process.exit(1);
    }

    const key = trailerBody.best.key;
    console.log(`     best trailer key: ${key}`);
    record('stream_url present', !!trailerBody.stream_url, trailerBody.stream_url);
    record('player_url present', !!trailerBody.player_url, trailerBody.player_url);
    record('VISIONOS client used', trailerBody.stream_info?.client === 'VISIONOS',
      trailerBody.stream_info?.client);

    // 2. Fetch the DASH MPD manifest.
    console.log(`\n[2] GET /y/${key} — DASH MPD manifest`);
    r = await fetch(`http://127.0.0.1:${srv.port}/y/${key}`, { signal: AbortSignal.timeout(30000) });
    const mpd = r.ok ? await r.text() : '';
    record('MPD manifest served', r.ok && mpd.includes('<MPD'),
      r.ok ? `${mpd.length} bytes` : `HTTP ${r.status}`);
    record('MPD has video representation', mpd.includes('id="video"'));
    record('MPD has audio representation', mpd.includes('id="audio"'));
    record('MPD uses proxied segment URLs', mpd.includes('/y?u='));

    // Extract a segment proxy URL from the MPD.
    const segMatch = mpd.match(/<BaseURL>([^<]+)<\/BaseURL>/);
    if (!segMatch) {
      console.log('\nFAIL: no BaseURL found in MPD');
      stop(srv.proc);
      process.exit(1);
    }
    const segmentUrl = segMatch[1];
    console.log(`     segment URL: ${segmentUrl.slice(0, 80)}...`);

    // 3. Fetch actual video bytes through the proxy.
    console.log('\n[3] GET segment through /y?u= proxy — verify video bytes');
    r = await fetch(segmentUrl, { signal: AbortSignal.timeout(30000) });
    const buf = Buffer.from(await r.arrayBuffer());
    record('segment fetch returns 200', r.status === 200, `HTTP ${r.status}, ${buf.length} bytes`);

    if (buf.length > 0) {
      // fMP4 init segment starts with 'ftyp' box at offset 4.
      // Also accept MP4 (ftyp at start) or TS (0x47 sync byte).
      const hasFtyp = buf.subarray(4, 8).toString('ascii') === 'ftyp';
      const hasTsSync = buf[0] === 0x47;
      const hasMp4 = buf.subarray(4, 8).toString('ascii').startsWith('ftyp');
      record('segment contains video data (ftyp/TS)', hasFtyp || hasTsSync || hasMp4,
        `first bytes: ${buf.subarray(0, 16).toString('hex')}`);
      record('segment has video content-type',
        /video|octet-stream|application/octet/.test(r.headers.get('content-type') || ''),
        r.headers.get('content-type'));
    }

    // 4. Range request — verify seekable (206 Partial Content).
    console.log('\n[4] Range request — verify seekable (206)');
    r = await fetch(segmentUrl, {
      headers: { Range: 'bytes=0-4095' },
      signal: AbortSignal.timeout(30000),
    });
    const rangeBuf = Buffer.from(await r.arrayBuffer());
    record('range request returns 206', r.status === 206, `HTTP ${r.status}, ${rangeBuf.length} bytes`);
    record('range returns data', rangeBuf.length > 0, `${rangeBuf.length} bytes`);

    // 5. Player page.
    console.log('\n[5] GET /p/:key — player page');
    r = await fetch(`http://127.0.0.1:${srv.port}/p/${key}`, { signal: AbortSignal.timeout(10000) });
    const html = r.ok ? await r.text() : '';
    record('player page served', r.ok && html.includes('dashjs'), `HTTP ${r.status}`);

  } catch (e) {
    record('test completed without crash', false, e.message);
  } finally {
    stop(srv.proc);
  }

  console.log('\n' + '='.repeat(50));
  const passed = results.filter(x => x.ok).length;
  const failed = results.length - passed;
  console.log(`Results: ${passed}/${results.length} passed, ${failed} failed`);

  // Write results for CI to commit.
  const summary = results.map(x => `${x.ok ? 'PASS' : 'FAIL'} | ${x.name} | ${x.detail || ''}`).join('\n');
  const fs = await import('node:fs');
  fs.writeFileSync(path.join(ROOT, 'trailer-live-results.txt'),
    `# Live trailer streaming test results — ${new Date().toISOString()}\n\n${summary}\n\n${passed}/${results.length} passed, ${failed} failed\n`);

  if (failed > 0) {
    console.log('\nFailures:');
    results.filter(x => !x.ok).forEach(x => console.log(`  FAIL: ${x.name} — ${x.detail}`));
    process.exit(1);
  }
  console.log('\n✓ ALL LIVE TESTS PASSED — videos play end-to-end');
  process.exit(0);
}

main();
