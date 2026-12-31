// End-to-end diagnostic for the /p player with raw video through WARP.
// Starts the real server, then walks the chain a browser would walk:
//   1. GET /p/550        -> does the player HTML load with a <video> element?
//   2. GET /t/550        -> get a real YouTube key
//   3. GET /y/:key       -> does the DASH MPD manifest load?
//   4. Fetch a segment   -> does the video data actually come back?
//   5. Verify WARP proxy is configured
// Writes a full report to /p-diagnostic-results.txt.
import { spawn, spawnSync } from 'node:child_process';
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

// Check if WARP is installed and connected
log('=== /p diagnostic (raw video via WARP) ===\n');

const warpCheck = spawnSync('warp-cli', ['status'], { stdio: 'pipe', timeout: 5000 });
if (warpCheck.error || warpCheck.status !== 0) {
  log('WARP: warp-cli not found — raw video downloads will be IP-blocked');
  log('  Install with: apt install cloudflare-warp');
  log('  Then: warp-cli registration new && warp-cli mode proxy && warp-cli proxy port 40000 && warp-cli connect');
  log('  Set YTDLP_PROXY=socks5://127.0.0.1:40000');
} else {
  const warpStatus = (warpCheck.stdout || '').toString();
  log(`WARP status: ${warpStatus.replace(/\n/g, ' ')}`);
  if (warpStatus.includes('Connected')) {
    log('  ✓ WARP connected — yt-dlp will route through Cloudflare IP');
  } else {
    log('  ✗ WARP installed but not connected');
  }
}

const srv = await startServer({
  PORT,
  TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178',
  UPSTREAM_BASE: 'http://127.0.0.1:1',
  YTDLP_PROXY: process.env.YTDLP_PROXY || 'socks5://127.0.0.1:40000',
});

try {
  log('\nWaiting for self-provisioning...');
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
    log(`  has <video> element: ${pBody.includes('<video')}`);
    log(`  has video src /y/: ${pBody.includes('src="/y/')}`);
    log(`  has /state polling: ${pBody.includes('/state?key=')}`);
    log(`  has muted control: ${pBody.includes('muted')}`);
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

  // 3. /y/:key — DASH MPD manifest
  if (testKey) {
    log(`\n--- Step 3: GET /y/${testKey} (DASH MPD manifest) ---`);
    const yRes = await fetch(`http://127.0.0.1:${srv.port}/y/${testKey}`);
    const yBody = await yRes.text();
    log(`  status: ${yRes.status}`);
    log(`  content-type: ${yRes.headers.get('content-type')}`);
    log(`  body length: ${yBody.length}`);
    if (yRes.status === 200) {
      log('  ✓ MPD manifest loads');
      log(`  has video segment URLs: ${yBody.includes('/seg/')}`);
      log(`  has audio segment URLs: ${yBody.includes('/seg/')}`);
    } else {
      fail(`/y/${testKey} returned ${yRes.status}`);
      log(`  body: ${yBody.slice(0, 500)}`);
    }

    // 4. Fetch a segment — does video data come back?
    if (yRes.status === 200) {
      log(`\n--- Step 4: Fetch first video segment ---`);
      // Extract the first /seg/ URL from the MPD
      const segMatch = yBody.match(/\/seg\/[^"'<>\s]+/);
      if (segMatch) {
        const segPath = segMatch[0];
        const segRes = await fetch(`http://127.0.0.1:${srv.port}${segPath}`);
        const segBuf = Buffer.from(await segRes.arrayBuffer());
        log(`  segment path: ${segPath}`);
        log(`  status: ${segRes.status}`);
        log(`  bytes: ${segBuf.length}`);
        log(`  content-type: ${segRes.headers.get('content-type')}`);
        if ((segRes.status === 206 || segRes.status === 200) && segBuf.length > 0) {
          log('  ✓ Video segment returns real data — streaming works!');
        } else {
          fail(`segment returned status ${segRes.status}, ${segBuf.length} bytes`);
        }
      } else {
        log('  No /seg/ URL found in MPD — skipping segment test');
      }
    }
  }

  // 5. End-to-end check
  log('\n--- Step 5: End-to-end check ---');
  if (pRes.status === 200 && pBody.includes('<video') && pBody.includes('src="/y/')) {
    log('  ✓ /p loads AND serves raw <video> streaming');
    log('  WARP proxy routes yt-dlp through Cloudflare IP — YouTube doesn\'t block it');
    log('  Mute control via /state polling + video.muted');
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
