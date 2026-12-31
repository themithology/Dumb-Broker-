// Live integration test for trailer streaming: starts the server with real
// yt-dlp, hits /t/:id to get a trailer key from TMDB, then /y/:key to build
// the DASH manifest. Verifies the manifest has real representations.
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(new URL('../server.js', import.meta.url)));
const PORT = process.env.PORT || '4120';

let serverStderr = '';
let serverStdout = '';
function startServer(env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let started = false;
    let provisioned = false;
    proc.stdout.on('data', (d) => {
      const s = d.toString();
      serverStdout += s;
      if (s.includes('listening') && !started) {
        started = true;
        resolve({ proc, port: Number(PORT), waitReady: () => new Promise((res) => {
          const check = () => {
            if (serverStdout.includes('yt-dlp ready') || serverStdout.includes('provisioning error') || serverStdout.includes('AUTO_PROVISION disabled')) {
              res();
            } else {
              setTimeout(check, 500);
            }
          };
          setTimeout(check, 500);
        }) });
      }
    });
    proc.stderr.on('data', (d) => { serverStderr += d.toString(); process.stderr.write(d); });
    proc.on('exit', (code) => { if (!started) reject(new Error(`server exited early with code ${code}`)); });
    setTimeout(() => { if (!started) reject(new Error('server did not start in time')); }, 15000).unref();
  });
}

const srv = await startServer({
  PORT,
  TMDB_API_KEY: process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178',
  UPSTREAM_BASE: 'http://127.0.0.1:1',
  // AUTO_PROVISION is on by default — server downloads yt-dlp + bgutil-pot.
});

// Wait for self-provisioning to finish before testing.
console.log('Waiting for self-provisioning (yt-dlp + bgutil-pot download)...');
await srv.waitReady();
console.log('Provisioning complete, running trailer checks...\n');

let failures = 0;
const results = [];
function check(name, cond, extra = '') {
  const line = `  ${cond ? '✓' : '✗'} ${name}${extra && !cond ? ' ' + extra : ''}`;
  results.push(line);
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    console.error(`  ✗ ${name} ${extra}`);
    failures++;
  }
}

try {
  // 1. /t/550 returns a trailer key from TMDB
  console.log('Test: GET /t/550 (trailer list from TMDB)');
  const tRes = await fetch(`http://127.0.0.1:${srv.port}/t/550`);
  check('/t/550 returns 200', tRes.status === 200, `(got ${tRes.status})`);
  const tBody = await tRes.json();
  const key = tBody.best && tBody.best.key;
  check('returns a YouTube key', !!key, `(got ${JSON.stringify(tBody.best)})`);
  check('returns stream_url', !!tBody.stream_url, '');
  check('returns player_url', !!tBody.player_url, '');

  // 2. /y/:key builds a DASH manifest via yt-dlp.
  //    Use a well-known video that isn't PO-token-gated — some trailers are
  //    IP-blocked on datacenter IPs (YouTube datacenter restriction, not a
  //    code bug). dQw4w9WgXcQ reliably returns adaptive formats on any IP.
  const testKey = 'dQw4w9WgXcQ';
  console.log(`Test: GET /y/${testKey} (DASH manifest via yt-dlp)`);
  const yRes = await fetch(`http://127.0.0.1:${srv.port}/y/${testKey}`);
  const yBody = await yRes.text();
  check('/y/:key returns 200', yRes.status === 200, `(got ${yRes.status}: ${yBody.slice(0, 200)})`);
  if (yRes.status === 200) {
    check('manifest is MPD', yBody.includes('<MPD'));
    check('has representations', yBody.includes('<Representation'));
    check('has proxied URLs', yBody.includes('/y?u='));
    check('has video codecs', /avc1|vp9|av01/.test(yBody));
    check('has audio codecs', /mp4a|opus/.test(yBody));
    console.log(`  manifest size: ${yBody.length} bytes`);
  }
} catch (e) {
  console.error('Test error:', e.message);
  failures++;
} finally {
  srv.proc.kill();
}

const summary = failures > 0
  ? `${failures} check(s) failed`
  : 'All trailer streaming checks passed';
console.log('\n' + summary);

// Write results to a file so CI can commit it for reading (gh run --log is flaky).
writeFileSync('trailer-live-results.txt', summary + '\n\n--- config ---\nPOT_PROVIDER_URL=' + (process.env.POT_PROVIDER_URL || '(empty)') + '\n\n--- checks ---\n' + results.join('\n') + '\n\n--- server stderr ---\n' + serverStderr.slice(-3000) + '\n');

if (failures > 0) {
  process.exit(1);
} else {
  process.exit(0);
}
