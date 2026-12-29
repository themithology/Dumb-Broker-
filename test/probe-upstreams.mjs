#!/usr/bin/env node
// Probe candidate keyless upstream subtitle addons and report which actually
// return subtitles via the standard Stremio protocol:
//   GET {base}/subtitles/movie/{imdb}.json  ->  { subtitles: [...] }
// Run in CI (has internet). Reports status + subtitle count for each.

const IMDB = 'tt0133093'; // The Matrix — widely available

const CANDIDATES = [
  { name: 'opensubtitles-v3.strem.io', base: 'https://opensubtitles-v3.strem.io' },
  { name: 'stremio-community-subtitles', base: 'https://stremio-community-subtitles.top' },
  { name: 'aiostream-subtitles', base: 'https://aiostream-subtitles.stremio.com' },
  { name: 'subsource (web path)', base: 'https://api.subsource.net' },
];

async function probe(c) {
  const url = `${c.base}/subtitles/movie/${IMDB}.json`;
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json' } });
    const ms = Date.now() - t0;
    if (!r.ok) return { ...c, ok: false, status: r.status, count: 0, ms, err: `HTTP ${r.status}` };
    const data = await r.json();
    const subs = Array.isArray(data.subtitles) ? data.subtitles : [];
    return { ...c, ok: subs.length > 0, status: r.status, count: subs.length, ms, err: null };
  } catch (e) {
    return { ...c, ok: false, status: 0, count: 0, ms: Date.now() - t0, err: e.message };
  }
}

const results = await Promise.all(CANDIDATES.map(probe));
console.log(`Probing ${results.length} candidates for ${IMDB}\n`);
for (const r of results) {
  const flag = r.ok ? 'OK  ' : 'FAIL';
  console.log(`[${flag}] ${r.name.padEnd(28)} ${r.base.padEnd(42)} status=${r.status} subs=${r.count} ${r.ms}ms${r.err ? '  (' + r.err + ')' : ''}`);
}

const working = results.filter((r) => r.ok);
console.log(`\n${working.length} keyless upstream(s) returned subtitles:`);
for (const r of working) console.log(`  -> ${r.base}`);

if (working.length === 0) {
  console.error('\nNo candidate returned subtitles keylessly.');
  process.exit(1);
}
