// End-to-end diagnostic for the /p black screen.
// Starts the real server (self-provisioned yt-dlp + bgutil-pot), then walks
// the entire chain a browser would walk:
//   1. GET /p/550        -> does the player HTML load?
//   2. GET /t/550        -> get a real YouTube key + stream_url
//   3. GET /y/:key       -> fetch the DASH MPD, inspect every Representation
//   4. GET /y?u=<seg>    -> fetch a real segment through the proxy, check
//                            that it returns binary video bytes, not HTML/error
//   5. Validate the MPD structure dash.js expects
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
  log('=== /p black-screen diagnostic ===\n');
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
    // fall back to a known-good key so we can still test the MPD/segment chain
    log('  No trailer key from TMDB — falling back to dQw4w9WgXcQ for MPD/segment test');
    log(`  (TMDB body: ${JSON.stringify(tBody).slice(0, 300)})`);
  }
  const testKey = key || 'dQw4w9WgXcQ';

  // 3. /y/:key — MPD manifest
  log(`\n--- Step 3: GET /y/${testKey} (DASH MPD) ---`);
  const yRes = await fetch(`http://127.0.0.1:${srv.port}/y/${testKey}`);
  const mpd = await yRes.text();
  log(`  status: ${yRes.status}`);
  log(`  content-type: ${yRes.headers.get('content-type')}`);
  log(`  body length: ${mpd.length}`);
  if (yRes.status === 200) {
    log('  ✓ MPD returned');
    log(`  has <MPD: ${mpd.includes('<MPD')}`);
    log(`  has Representation: ${mpd.includes('<Representation')}`);
    log(`  has proxied /y?u=: ${mpd.includes('/y?u=')}`);
    log(`  has m3u8 (BAD): ${mpd.includes('.m3u8')}`);
    log(`  has hls_playlist (BAD): ${mpd.includes('hls_playlist')}`);

    // Report which player client the server used to extract formats.
    const clientMatch = mpd.match(/<!-- client: ([^>]+) -->/);
    if (clientMatch) {
      log(`  player client used: ${clientMatch[1]}`);
    }

    // Extract all BaseURL URLs (decode HTML entities first — XML escapes &)
    const baseUrls = [...mpd.matchAll(/<BaseURL>(.*?)<\/BaseURL>/g)]
      .map((m) => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"'));
    log(`\n  BaseURL count: ${baseUrls.length}`);
    baseUrls.forEach((u, i) => {
      log(`  [${i}] ${u}`);
    });

    // Check for any non-https URLs
    const nonHttps = baseUrls.filter((u) => !u.startsWith('http://'));
    // In CI, http://127.0.0.1 is expected (local test). On the deployed site
    // these should all be https://.
    log(`\n  non-https count: ${baseUrls.length - nonHttps.length} (expected http in CI local test)`);

    // 4. Fetch a real segment through the proxy
    if (baseUrls.length > 0) {
      // Fetch the full BaseURL directly — it already contains ?u=, &ua=,
      // &origin=, &referer= all encoded. This is exactly what dash.js does.
      const proxyUrl = new URL(baseUrls[0]);
      const decoded = proxyUrl.searchParams.get('u') || '';
      const uaParam = proxyUrl.searchParams.get('ua') || '';
      const originParam = proxyUrl.searchParams.get('origin') || '';
      const refererParam = proxyUrl.searchParams.get('referer') || '';
      log(`\n--- Step 4: GET /y?u= (first segment through proxy) ---`);
      log(`  upstream URL: ${decoded.slice(0, 120)}...`);
      log(`  UA param: ${uaParam ? uaParam.slice(0, 60) + '...' : '(empty)'}`);
      log(`  Origin param: ${originParam || '(empty)'}`);
      log(`  Referer param: ${refererParam || '(empty)'}`);
      const segRes = await fetch(baseUrls[0], {
        headers: { 'Range': 'bytes=0-4095' },
      });
      const segBuf = Buffer.from(await segRes.arrayBuffer());
      log(`  proxy status: ${segRes.status}`);
      log(`  proxy content-type: ${segRes.headers.get('content-type')}`);
      log(`  proxy content-length: ${segRes.headers.get('content-length')}`);
      log(`  body bytes: ${segBuf.length}`);
      log(`  body hex head: ${segBuf.slice(0, 32).toString('hex')}`);
      log(`  body as text head: ${segBuf.slice(0, 120).toString('utf8')}`);

      // 4b. Direct fetch comparison — bypass the proxy, hit YouTube directly
      // with the same headers the proxy/probe uses. Tests both small and large
      // Range, with and without User-Agent, to pinpoint the 403 trigger.
      log(`\n--- Step 4b: Direct fetch (bypass proxy) ---`);
      const DIAG_UA = 'subtitles-api/1.0 (+https://github.com/)';
      // Test 1: small Range, no UA (what the diagnostic did before)
      const t1 = await fetch(decoded, {
        headers: { 'Range': 'bytes=0-4095' },
        signal: AbortSignal.timeout(10000),
      });
      const t1Buf = Buffer.from(await t1.arrayBuffer());
      log(`  [1] small Range, no UA:       status=${t1.status}, bytes=${t1Buf.length}`);
      // Test 2: large Range, no UA
      const t2 = await fetch(decoded, {
        headers: { 'Range': 'bytes=0-1048575' },
        signal: AbortSignal.timeout(10000),
      });
      const t2Buf = Buffer.from(await t2.arrayBuffer());
      log(`  [2] large Range, no UA:       status=${t2.status}, bytes=${t2Buf.length}`);
      // Test 3: large Range, with UA (matches probe)
      const t3 = await fetch(decoded, {
        headers: { 'User-Agent': DIAG_UA, 'Range': 'bytes=0-1048575' },
        signal: AbortSignal.timeout(10000),
      });
      const t3Buf = Buffer.from(await t3.arrayBuffer());
      log(`  [3] large Range, with UA:     status=${t3.status}, bytes=${t3Buf.length}`);
      // Test 4: no Range, with UA
      const t4 = await fetch(decoded, {
        headers: { 'User-Agent': DIAG_UA },
        signal: AbortSignal.timeout(10000),
      });
      const t4Buf = Buffer.from(await t4.arrayBuffer());
      log(`  [4] no Range, with UA:        status=${t4.status}, bytes=${t4Buf.length}`);
      if (t3.status === 206) {
        log('  ✓ UA + large Range works — proxy must match these headers exactly');
      } else if (t4.status === 206) {
        log('  ✓ UA + no Range works — Range header itself triggers 403');
      } else {
        log(`  ? All direct fetches failed — URL may be IP-bound or stale`);
      }

      // Check if it's HTML (error page) vs binary video
      if (segBuf.slice(0, 1).toString() === '<' || segBuf.toString('utf8', 0, 50).includes('<!DOCTYPE') || segBuf.toString('utf8', 0, 50).includes('<html')) {
        fail('segment returned HTML, not binary video');
        log(`  full body: ${segBuf.toString('utf8', 0, 800)}`);
      } else if (segBuf.length < 100) {
        fail(`segment too small (${segBuf.length} bytes)`);
      } else {
        log('  ✓ segment returns binary data');
        // Check for fMP4 init segment markers
        const hex = segBuf.toString('hex');
        log(`  has 'moof' box: ${segBuf.includes('moof')}`);
        log(`  has 'ftyp' box: ${segBuf.includes('ftyp')}`);
        log(`  has 'mdat' box: ${segBuf.includes('mdat')}`);
      }
    }
  } else {
    fail(`/y/${testKey} returned ${yRes.status}`);
    log(`  body: ${mpd.slice(0, 500)}`);
  }

  // 5. MPD structure validation (what dash.js needs)
  log('\n--- Step 5: MPD structure validation ---');
  if (yRes.status === 200) {
    const checks = [
      ['has xmlns', mpd.includes('urn:mpeg:dash:schema:mpd:2011')],
      ['has <Period>', mpd.includes('<Period>')],
      ['has AdaptationSet', mpd.includes('<AdaptationSet')],
      ['has SegmentBase', mpd.includes('<SegmentBase')],
      ['has Initialization range', mpd.includes('Initialization')],
      ['has bandwidth attribute', /bandwidth="\d+"/.test(mpd)],
      ['has codecs attribute', /codecs="[^"]+"/.test(mpd)],
      ['video AdaptationSet present', /mimeType="video\/mp4"/.test(mpd)],
      ['audio AdaptationSet present', /mimeType="audio\/mp4"/.test(mpd)],
    ];
    for (const [name, cond] of checks) {
      if (cond) log(`  ✓ ${name}`);
      else fail(`missing ${name}`);
    }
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
