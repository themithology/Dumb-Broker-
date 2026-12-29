#!/usr/bin/env node
// Probe DIRECT (non-Stremio-protocol) keyless subtitle sources to find a
// non-rate-limited fallback. Run in CI (has internet).
// Tests each candidate's real endpoint and reports whether it returns subtitles.

const IMDB = 'tt0133093'; // The Matrix

const CANDIDATES = [
  {
    name: 'subtitles.website (stremio endpoint)',
    kind: 'json',
    url: `https://subtitles.website/stremio/subtitles/movie/${IMDB}.json`,
    check: (data) => (Array.isArray(data.subtitles) ? data.subtitles.length : 0),
  },
  {
    name: 'subtitles.website (strapi search)',
    kind: 'json',
    url: `https://subtitles.website/strapi/api/search/subtitles?imdb=${IMDB}&language=en`,
    check: (data) => (Array.isArray(data.data) ? data.data.length : 0),
  },
  {
    name: 'opensubtitles-v3.strem.io (baseline)',
    kind: 'json',
    url: `https://opensubtitles-v3.strem.io/subtitles/movie/${IMDB}.json`,
    check: (data) => (Array.isArray(data.subtitles) ? data.subtitles.length : 0),
  },
];

async function probe(c) {
  const t0 = Date.now();
  try {
    const r = await fetch(c.url, { signal: AbortSignal.timeout(15000), headers: { Accept: c.kind === 'json' ? 'application/json' : 'text/html', 'User-Agent': 'subtitles-api-probe/1.0' } });
    const ms = Date.now() - t0;
    if (!r.ok) return { ...c, ok: false, status: r.status, count: 0, ms, err: `HTTP ${r.status}` };
    const body = c.kind === 'json' ? await r.json() : await r.text();
    const count = c.check(body);
    return { ...c, ok: count > 0, status: r.status, count, ms, err: null };
  } catch (e) {
    return { ...c, ok: false, status: 0, count: 0, ms: Date.now() - t0, err: e.message };
  }
}

const results = await Promise.all(CANDIDATES.map(probe));
console.log(`Probing ${results.length} direct keyless sources for ${IMDB}\n`);
for (const r of results) {
  const flag = r.ok ? 'OK  ' : 'FAIL';
  console.log(`[${flag}] ${r.name.padEnd(34)} status=${r.status} subs=${r.count} ${r.ms}ms${r.err ? '  (' + r.err + ')' : ''}`);
}

const working = results.filter((r) => r.ok);
console.log(`\n${working.length} keyless non-rate-limited source(s) returned subtitles:`);
for (const r of working) console.log(`  -> ${r.name}: ${r.url}`);

if (working.length === 0) {
  console.error('\nNo direct keyless source returned subtitles.');
  process.exit(1);
}
