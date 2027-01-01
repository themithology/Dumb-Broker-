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

  const srv = await startServer();
  say(`[server] started on port ${srv.port}`);

  const results = [];
  function record(name, ok, detail) {
    results.push({ name, ok, detail });
    say(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  }

  try {
    // 1. Get trailer list for a known movie with YouTube trailers.
    say('\n[1] GET /t/550 — resolve trailer from TMDB + InnerTube');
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
    record('stream_url present', !!trailerBody.stream_url, trailerBody.stream_url);
    record('player_url present', !!trailerBody.player_url, trailerBody.player_url);
    record('VISIONOS client used', trailerBody.stream_info?.client === 'VISIONOS',
      trailerBody.stream_info?.client);

    // 2. Fetch the DASH MPD manifest.
    say(`\n[2] GET /y/${key} — DASH MPD manifest`);
    r = await fetch(`http://127.0.0.1:${srv.port}/y/${key}`, { signal: AbortSignal.timeout(30000) });
    const mpd = r.ok ? await r.text() : '';
    say(`  HTTP ${r.status}, ${mpd.length} bytes`);
    say(`  MPD preview: ${mpd.slice(0, 300)}`);
    record('MPD manifest served', r.ok && mpd.includes('<MPD'),
      r.ok ? `${mpd.length} bytes` : `HTTP ${r.status}`);
    record('MPD has video representation', mpd.includes('id="video"'));
    record('MPD has audio representation', mpd.includes('id="audio"'));
    record('MPD uses proxied segment URLs', mpd.includes('/y?u='));

    const segMatch = mpd.match(/<BaseURL>([^<]+)<\/BaseURL>/);
    if (!segMatch) {
      say('\nFAIL: no BaseURL found in MPD');
      throw new Error('no BaseURL');
    }
    const segmentUrl = segMatch[1];
    say(`     segment URL: ${segmentUrl.slice(0, 100)}...`);

    // 3. Fetch actual video bytes through the proxy.
    say('\n[3] GET segment through /y?u= proxy — verify video bytes');
    r = await fetch(segmentUrl, { signal: AbortSignal.timeout(30000) });
    const buf = Buffer.from(await r.arrayBuffer());
    say(`  HTTP ${r.status}, ${buf.length} bytes, content-type: ${r.headers.get('content-type')}`);
    if (buf.length > 0) {
      say(`  first bytes hex: ${buf.subarray(0, 24).toString('hex')}`);
      say(`  bytes 4-8: ${buf.subarray(4, 8).toString('ascii')}`);
    }
    record('segment fetch returns 200', r.status === 200, `HTTP ${r.status}, ${buf.length} bytes`);

    if (buf.length > 0) {
      const hasFtyp = buf.subarray(4, 8).toString('ascii') === 'ftyp';
      const hasTsSync = buf[0] === 0x47;
      const hasMp4 = buf.subarray(4, 8).toString('ascii').startsWith('ftyp');
      record('segment contains video data (ftyp/TS)', hasFtyp || hasTsSync || hasMp4,
        `first bytes: ${buf.subarray(0, 16).toString('hex')}`);
      record('segment has video content-type',
        /video|octet-stream|application\/octet/.test(r.headers.get('content-type') || ''),
        r.headers.get('content-type'));
    }

    // 4. Range request — verify seekable (206 Partial Content).
    say('\n[4] Range request — verify seekable (206)');
    r = await fetch(segmentUrl, {
      headers: { Range: 'bytes=0-4095' },
      signal: AbortSignal.timeout(30000),
    });
    const rangeBuf = Buffer.from(await r.arrayBuffer());
    say(`  HTTP ${r.status}, ${rangeBuf.length} bytes`);
    record('range request returns 206', r.status === 206, `HTTP ${r.status}, ${rangeBuf.length} bytes`);
    record('range returns data', rangeBuf.length > 0, `${rangeBuf.length} bytes`);

    // 5. Player page.
    say('\n[5] GET /p/:key — player page');
    r = await fetch(`http://127.0.0.1:${srv.port}/p/${key}`, { signal: AbortSignal.timeout(10000) });
    const html = r.ok ? await r.text() : '';
    record('player page served', r.ok && html.includes('dashjs'), `HTTP ${r.status}`);

  } catch (e) {
    say(`\nERROR: ${e.message}`);
    record('test completed without crash', false, e.message);
  } finally {
    srv.proc.kill();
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

  // Push diagnostics to a branch via GitHub API so they're accessible.
  try {
    const token = process.env.GITHUB_TOKEN;
    const repo = process.env.GITHUB_REPOSITORY;
    if (token && repo) {
      const [owner, repoName] = repo.split('/');
      const content = Buffer.from(log.join('\n')).toString('base64');
      const branch = 'trailer-diagnostics';

      // Get the current ref for the branch (or use empty tree if not exists)
      const refRes = await fetch(`https://api.github.com/repos/${owner}/${repoName}/git/ref/heads/${branch}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      });

      let parentSha = null;
      if (refRes.ok) {
        const ref = await refRes.json();
        parentSha = ref.object.sha;
      }

      // Create a tree with the diagnostics file
      const treeRes = await fetch(`https://api.github.com/repos/${owner}/${repoName}/git/trees`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          tree: [{ path: 'trailer-live-results.txt', mode: '100644', type: 'blob', content }],
          parent: parentSha || undefined,
        }),
      });
      const tree = await treeRes.json();
      if (tree.sha) {
        // Create commit
        const commitRes = await fetch(`https://api.github.com/repos/${owner}/${repoName}/git/commits`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: `trailer-live diagnostics ${new Date().toISOString()}`,
            tree: tree.sha,
            parents: parentSha ? [parentSha] : [],
          }),
        });
        const commit = await commitRes.json();
        if (commit.sha) {
          // Update or create the branch ref
          if (parentSha) {
            await fetch(`https://api.github.com/repos/${owner}/${repoName}/git/refs/heads/${branch}`, {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ sha: commit.sha }),
            });
          } else {
            await fetch(`https://api.github.com/repos/${owner}/${repoName}/git/refs`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
            });
          }
          say(`\nDiagnostics pushed to branch: ${branch}`);
        } else {
          say(`\nCommit creation failed: ${JSON.stringify(commit).slice(0, 200)}`);
        }
      } else {
        say(`\nTree creation failed: ${JSON.stringify(tree).slice(0, 200)}`);
      }
    }
  } catch (e) {
    say(`\nDiagnostics push error: ${e.message}`);
  }

  process.exit(failed > 0 ? 1 : 0);
}

main();
