// End-to-end diagnostic for the /p black screen.
// Starts the real server, then walks the chain a browser would walk:
//   1. GET /p/550        -> does the player HTML load?
//   2. GET /t/550        -> get a real YouTube key
//   3. Verify the player HTML embeds YouTube's embed iframe
//   4. Verify the embed URL matches the trailer key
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
  log('=== /p black-screen diagnostic (embed iframe) ===\n');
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
    log(`  has iframe: ${pBody.includes('iframe')}`);
    log(`  has youtube embed URL: ${pBody.includes('youtube.com/embed/')}`);
    log(`  has postMessage mute control: ${pBody.includes('postMessage')}`);
    log(`  has /state polling: ${pBody.includes('/state?key=')}`);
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
    log('  No trailer key from TMDB — using first trailer from list');
    const firstTrailer = (tBody.trailers || []).find((t) => t.site === 'youtube' && t.key);
    if (firstTrailer) {
      log(`  Using key: ${firstTrailer.key}`);
      best.key = firstTrailer.key;
    }
  }
  const testKey = best.key;

  // 3. Verify the player HTML embeds the correct key
  if (testKey && pRes.status === 200) {
    log(`\n--- Step 3: Verify embed URL matches key ${testKey} ---`);
    const embedUrl = `youtube.com/embed/${testKey}`;
    log(`  embed URL in HTML: ${pBody.includes(embedUrl)}`);
    if (pBody.includes(embedUrl)) {
      log('  ✓ embed iframe references the correct YouTube key');
    } else {
      fail('embed iframe does not reference the correct YouTube key');
    }
  }

  // 4. End-to-end check
  log('\n--- Step 4: End-to-end check ---');
  if (pRes.status === 200 && pBody.includes('youtube.com/embed/')) {
    log('  ✓ /p loads AND embeds YouTube player — should work in any browser');
    log('  The embed player handles IP-blocking internally — no server-side');
    log('  streaming needed. Mute control via postMessage + /state polling.');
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
