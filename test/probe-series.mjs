#!/usr/bin/env node
// Probe REAL series subtitle endpoints to find why TV shows aren't working.
// Run in CI (has internet). Tests the exact path the server requests.

const SERIES = [
  { imdb: 'tt0944947', s: 1, e: 1, name: 'Game of Thrones S01E01' },
  { imdb: 'tt0460681', s: 1, e: 1, name: 'Breaking Bad S01E01' },
  { imdb: 'tt0306414', s: 1, e: 1, name: 'Lost S01E01' },
  { imdb: 'tt1439629', s: 1, e: 1, name: 'True Detective S01E01' },
];

const BASES = [
  { name: 'opensubtitles-v3.strem.io', base: 'https://opensubtitles-v3.strem.io' },
  { name: 'subtitles.website', base: 'https://subtitles.website/stremio' },
];

async function probe(base, series) {
  const path = `/subtitles/series/${series.imdb}:${series.s}:${series.e}.json`;
  const url = `${base}${path}`;
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json' } });
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, status: r.status, count: 0, ms, err: `HTTP ${r.status}` };
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, status: r.status, count: 0, ms, err: `non-JSON body (${text.slice(0, 80)})` }; }
    const subs = Array.isArray(data.subtitles) ? data.subtitles : [];
    return { ok: subs.length > 0, status: r.status, count: subs.length, ms, err: null, keys: Object.keys(data) };
  } catch (e) {
    return { ok: false, status: 0, count: 0, ms: Date.now() - t0, err: e.message };
  }
}

const lines = [];
for (const s of SERIES) {
  lines.push(`\n=== ${s.name} (${s.imdb}) ===`);
  for (const b of BASES) {
    const r = await probe(b.base, s);
    const flag = r.ok ? 'OK  ' : 'FAIL';
    const detail = r.err ? ` (${r.err})` : ` keys=${(r.keys || []).join(',')}`;
    lines.push(`  [${flag}] ${b.name.padEnd(26)} status=${r.status} subs=${r.count} ${r.ms}ms${detail}`);
  }
}
const out = lines.join('\n');
console.log(out);

// commit results to branch for reliable retrieval
try {
  if (process.env.GITHUB_TOKEN) {
    await fetch('https://api.github.com/repos/themithology/Dumb-Broker-/contents/series-probe.txt', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'series probe results', content: Buffer.from(out).toString('base64') }),
    });
    console.log('\nResults written to series-probe.txt');
  }
} catch (e) {
  console.log(`\n(write skipped: ${e.message})`);
}
