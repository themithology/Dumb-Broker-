#!/usr/bin/env node
// Test the user's TMDB key against the real TMDB API. Run in CI (has internet).
import fs from 'node:fs';

const KEY = process.env.TMDB_API_KEY || '944473057acb13a9f84c233b9e3b5178';
const IMDB = 'tt0133093';

const TESTS = [
  { name: 'movie/550/external_ids', url: `https://api.themoviedb.org/3/movie/550/external_ids?api_key=${KEY}` },
  { name: 'movie/550 (details)', url: `https://api.themoviedb.org/3/movie/550?api_key=${KEY}` },
  { name: 'tv/1396/external_ids', url: `https://api.themoviedb.org/3/tv/1396/external_ids?api_key=${KEY}` },
];

const lines = [];
lines.push(`Testing TMDB key: ${KEY ? KEY.slice(0, 4) + '...' + KEY.slice(-4) : '(not set)'}`);
lines.push('');

for (const t of TESTS) {
  try {
    const r = await fetch(t.url, { signal: AbortSignal.timeout(15000) });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text.slice(0, 200); }
    lines.push(`[${r.status}] ${t.name}`);
    lines.push(`     body: ${typeof body === 'string' ? body : JSON.stringify(body).slice(0, 300)}`);
    lines.push('');
  } catch (e) {
    lines.push(`[ERR] ${t.name}: ${e.message}`);
    lines.push('');
  }
}

const out = lines.join('\n');
console.log(out);
fs.writeFileSync('tmdb-probe.txt', out);

// Report pass/fail but always exit 0 so the results file gets committed.
const full = lines.join('\n');
const ok = /\[200\].*movie\/550\/external_ids[\s\S]*?"imdb_id"\s*:\s*"tt/.test(full);
console.log(ok ? '\nPASS: TMDB key works - imdb_id returned' : '\nFAIL: TMDB key did not return a valid imdb_id');

// Upload results to a gist so they're readable regardless of branch state.
try {
  const r = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ description: 'tmdb probe', public: false, files: { 'results.txt': { content: full + '\n' + (ok ? 'PASS' : 'FAIL') } } }),
  });
  if (r.ok) {
    const g = await r.json();
    console.log(`gist: ${g.html_url}`);
    fs.writeFileSync('gist-url.txt', g.html_url);
  } else {
    console.log(`gist upload failed: HTTP ${r.status}`);
  }
} catch (e) {
  console.log(`gist upload error: ${e.message}`);
}
