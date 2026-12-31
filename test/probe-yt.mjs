// Probe YouTube InnerTube player endpoint with multiple clients to find which
// (if any) returns playable adaptive formats without a PO token. Runs in CI
// (sandbox has no outbound to YouTube). Also tests whether the returned
// format URLs are actually fetchable.
const VIDEO = process.env.PROBE_VIDEO || 'dQw4w9WgXcQ';
const API = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

const CLIENTS = [
  {
    name: 'ANDROID',
    client: { clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30, hl: 'en', gl: 'US' },
    ua: 'com.google.android.youtube/19.09.37 (Linux; U; Android 14) gzip',
    cn: '3',
  },
  {
    name: 'IOS',
    client: { clientName: 'IOS', clientVersion: '19.09.3', deviceModel: 'iPhone14,3', hl: 'en', gl: 'US' },
    ua: 'com.google.ios.youtube/19.09.3 (iPhone14,3; U; CPU iOS 15_6 like Mac OS X)',
    cn: '5',
  },
  {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    client: { clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0', hl: 'en', gl: 'US' },
    ua: 'Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15',
    cn: '85',
    thirdParty: { embedUrl: 'https://www.youtube.com' },
  },
  {
    name: 'WEB',
    client: { clientName: 'WEB', clientVersion: '2.20240702.01.00', hl: 'en', gl: 'US' },
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    cn: '1',
  },
];

const results = [];

for (const c of CLIENTS) {
  const body = {
    context: { client: c.client },
    videoId: VIDEO,
    contentCheckOk: true,
    racyCheckOk: true,
  };
  if (c.thirdParty) body.context.thirdParty = c.thirdParty;

  const entry = { client: c.name };
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': c.ua,
        'X-YouTube-Client-Name': c.cn,
        'X-YouTube-Client-Version': c.client.clientVersion,
        ...(c.name === 'WEB' ? { Origin: 'https://www.youtube.com', Referer: `https://www.youtube.com/watch?v=${VIDEO}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    const ps = data && data.playabilityStatus;
    const sd = data && data.streamingData;
    const af = sd && sd.adaptiveFormats;
    entry.httpStatus = res.status;
    entry.playability = ps ? ps.status : '(no playabilityStatus)';
    entry.reason = ps ? ps.reason : null;
    entry.adaptiveFormats = af ? af.length : 0;
    entry.hasDirectUrl = !!(af && af.some((f) => f.url));
    entry.hasSignatureCipher = !!(af && af.some((f) => f.signatureCipher));
    entry.hlsvp = sd ? sd.hlsvp : null;
    entry.dashmpd = sd ? sd.dashmpd : null;

    // If we got direct URLs, test fetching the first one (HEAD/range) to see
    // if it's actually usable for streaming.
    if (entry.hasDirectUrl && af) {
      const f = af.find((x) => x.url);
      try {
        const fr = await fetch(f.url, { headers: { Range: 'bytes=0-1023' }, redirect: 'manual' });
        entry.firstFormatFetch = { status: fr.status, contentType: fr.headers.get('content-type'), acceptRanges: fr.headers.get('accept-ranges') };
      } catch (e) {
        entry.firstFormatFetch = { error: e.message };
      }
    }
  } catch (e) {
    entry.error = e.message;
  }
  results.push(entry);
}

const out = JSON.stringify(results, null, 2);
console.log(out);
// Also write to a file so CI can commit it for reading (gh run --log is flaky).
const { writeFileSync } = await import('node:fs');
writeFileSync('yt-probe-results.txt', out + '\n');
