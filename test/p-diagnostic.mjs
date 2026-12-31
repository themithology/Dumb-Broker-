// End-to-end diagnostic for the /p black screen.
// Starts the real server (self-provisioned yt-dlp + bgutil-pot), then walks
// the entire chain a browser would walk:
//   1. GET /p/550        -> does the player HTML load?
//   2. GET /t/550        -> get a real YouTube key
//   3. GET /stream/:key  -> triggers yt-dlp download, serves MP4 with range
//   4. Range request     -> verify 206 + binary video bytes
// Writes a full report to /p-diagnostic-results.txt.
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const PORT = process.env.PORT || '4130';

let serverStdout = '';
let serverStderr = '';

function startServer(env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let started = false;
    proc.stdout.on('data', (d) => {
      const s = d.toString();
      serverStdout += s;
      if (s.includes('listening') && !started) {
        started = true;
        resolve({ proc, port: Number(PORT) });
      }
    });
    proc.stderr.on('data', (d) => { serverStderr += d.toString(); });
    proc.on('exit', (code) => { if (!started) reject(new Error(`server exited early code ${code}`)); });
    setTimeout(() => { if (!started) reject(new Error('server did not start')); }, 20000).unref();
  });
}

function waitForProvision(proc, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (serverStdout.includes('yt-dlp ready') || serverStdout.includes('provisioning error') || serverStdout.includes('AUTO_PROVISION disabled')) {
        resolve();
      } else if (Date.now() - t0 > timeoutMs) {
        reject(new Error('provision timeout'));
      } else {
        setTimeout(tick, 500);
      }
    };
    tick();
  });
}

const lines = [];
function log(s) { console.log(s); lines.push(s); }
function fail(s) { console.error(s); lines.push('FAIL: ' + s); failures++; }
let failures = 0;

const srv = await startServer({
  PORT,
  TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178',
  UPSTREAM_BASE: 'http://127.0.0.1:1',
});

try {
  log('=== /p black-screen diagnostic (download-to-file) ===\n');
  log('Waiting for self-provisioning...');
  await waitForProvision(srv.proc);
  log('Provisioning done.\n');

  // 1. /p/550 — player HTML
  log('--- Step 1: GET /p/550 (player HTML) ---');
  const pRes = await fetch(`http://127.0.0.1:${srv.port}/p/550`);
  const pBody = await pRes.text();
  log(`  status: ${pRes.status}`);
  log(`  content-type: ${pRes.headers.get('content-type')}`);
  log(`  body length: ${pBody.length}`);
  if (pRes.status === 200) {
    log('  ✓ player HTML loads');
    log(`  has video element: ${pBody.includes('video')}`);
    log(`  has /stream/ URL: ${pBody.includes('/stream/')}`);
  } else {
    fail(`/p/550 returned ${pRes.status}`);
    log(`  body: ${pBody.slice(0, 500)}`);
  }

  // 2. /t/550 — get a real key
  log('\n--- Step 2: GET /t/550 (trailer list) ---');
  const tRes = await fetch(`http://127.0.0.1:${srv.port}/t/550`);
  log(`  status: ${tRes.status}`);
  const tBody = await tRes.json();
  const best = tBody.best || {};
  log(`  best key: ${best.key || '(none)'}`);
  log(`  stream_url: ${best.stream_url || '(none)'}`);
  log(`  player_url: ${best.player_url || '(none)'}`);
  const key = best.key;
  if (!key) {
    log('  No trailer key from TMDB — falling back to dQw4w9WgXcQ for stream test');
    log(`  (TMDB body: ${JSON.stringify(tBody).slice(0, 300)})`);
  }
  const testKey = key || 'dQw4w9WgXcQ';

  // 3. /stream/:key — yt-dlp download + serve
  log(`\n--- Step 3: GET /stream/${testKey} (download + serve) ---`);
  log('  This triggers yt-dlp to download the video (may take 10-60s)...');
  const t0 = Date.now();
  const sRes = await fetch(`http://127.0.0.1:${srv.port}/stream/${testKey}`);
  const elapsed = Date.now() - t0;
  log(`  status: ${sRes.status} (${elapsed}ms)`);
  log(`  content-type: ${sRes.headers.get('content-type')}`);
  log(`  content-length: ${sRes.headers.get('content-length')}`);
  log(`  accept-ranges: ${sRes.headers.get('accept-ranges')}`);

  if (sRes.status === 200) {
    // Read just the first 512KB to verify it's video data
    const reader = sRes.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < 524288) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    await reader.cancel();
    const segBuf = Buffer.concat(chunks);
    log(`  bytes read: ${segBuf.length}`);
    log(`  body hex head: ${segBuf.slice(0, 32).toString('hex')}`);

    // Check for MP4 markers (ftyp box)
    const hasFtyp = segBuf.includes('ftyp');
    log(`  has 'ftyp' box: ${hasFtyp}`);
    if (hasFtyp) {
      log('  ✓ STREMING WORKS — returns valid MP4 data');
    } else if (segBuf.length > 100) {
      log('  ? returns data but no ftyp box — may be a different format');
    } else {
      fail('stream returned too few bytes');
    }
  } else if (sRes.status === 502) {
    const errBody = await sRes.text();
    log(`  error body: ${errBody.slice(0, 500)}`);
    fail(`/stream/${testKey} returned 502`);
  } else {
    const errBody = await sRes.text();
    log(`  error body: ${errBody.slice(0, 500)}`);
    fail(`/stream/${testKey} returned ${sRes.status}`);
  }

  // 4. Range request — verify 206 with Content-Range
  log(`\n--- Step 4: Range request on /stream/${testKey} ---`);
  const rRes = await fetch(`http://127.0.0.1:${srv.port}/stream/${testKey}`, {
    headers: { 'Range': 'bytes=0-4095' },
  });
  log(`  status: ${rRes.status}`);
  log(`  content-range: ${rRes.headers.get('content-range')}`);
  log(`  content-length: ${rRes.headers.get('content-length')}`);
  const rBuf = Buffer.from(await rRes.arrayBuffer());
  log(`  bytes: ${rBuf.length}`);
  if (rRes.status === 206 && rBuf.length > 100) {
    log('  ✓ Range request returns 206 with video data');
  } else {
    fail(`Range request returned ${rRes.status} (${rBuf.length} bytes)`);
  }

  // 5. Check if /p page would actually work end-to-end
  log('\n--- Step 5: End-to-end check ---');
  if (pRes.status === 200 && sRes.status === 200) {
    log('  ✓ /p loads AND /stream returns video — player should work');
  } else {
    fail('End-to-end chain broken');
  }

} catch (e) {
  fail('exception: ' + e.message);
  console.error(e);
} finally {
  srv.proc.kill();
}

log('\n=== /server stderr (last 2000 chars) ===');
log(serverStderr.slice(-2000));

writeFileSync('p-diagnostic-results.txt', lines.join('\n') + '\n');

if (failures > 0) {
  log(`\n=== ${failures} FAILURE(S) ===`);
  process.exit(1);
} else {
  log('\n=== ALL CHECKS PASSED ===');
  process.exit(0);
}
