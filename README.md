# Subtitles API

A small, **dependency-free Node.js** server that serves subtitle lists keyed by **TMDB id or IMDb id**.
Built from the SubRanker architecture (upstream Stremio subtitle addons) but exposed as a
clean HTTP API — no build step, no native modules, `node server.js` is enough.

No paid sources, no subtitle API keys: the two keyless subtitle sources are built into the
code. The only key needed is `TMDB_API_KEY`, which is for TMDB→IMDb id mapping, not for subtitles.

## Endpoints

| Route | Description |
|---|---|
| `GET /m/:id` | Movie subtitles — `:id` is a TMDB id (`550`) **or** an IMDb id (`tt0137523`) |
| `GET /s/:id/:season/:episode` | Episode subtitles — `:id` is a TMDB id **or** an IMDb id |
| `GET /t/:id` | Trailer list for a movie/show — resolves YouTube trailer keys from TMDB |
| `GET /t/m/:id` | Trailer list, movie namespace only |
| `GET /t/s/:id` | Trailer list, series namespace only |
| `GET /p/:key` | Raw video player page — YouTube trailer playback via Service Worker |
| `GET /sw.js` | Service Worker — client-side YouTube InnerTube resolution + media proxy |
| `GET /health` | Liveness check → `{ "ok": true }` |
| `GET /d?u=URL` | Generic SSRF-guarded subtitle proxy |

### Query params (on `/m` and `/s`)

- `?langs=en,es` — filter **and** sort by language (default: **all languages**, no filter)
- `?raw=1` — return everything unfiltered (no cleaning, no language filter)
- `?limit=20` — cap the number of results

### Response shape

```json
{
  "tmdb_id": 550,
  "imdb_id": "tt0133093",
  "input_id": "550",
  "type": "movie",
  "season": null,
  "episode": null,
  "count": 1,
  "raw_count": 240,
  "per_lang_limit": 5,
  "failed_upstreams": [],
  "subtitles": [
    {
      "id": "subs:12345",
      "url": "https://example.com/movie.en.srt",
      "lang": "en",
      "release": "BluRay.x264",
      "fileName": "movie.en.srt",
      "source": "subs"
    }
  ]
}
```

`tmdb_id` is `null` when you pass an IMDb id (`input_id` shows what you sent).

### Cleaning (built-in)

By default the response is **cleaned**: after merging all sources, the server keeps
only the **top 5 subtitles per language** and discards the rest (upstreams already rank
by rating/popularity, so the best 5 per language are kept). `raw_count` shows how many
were found before cleaning; `count` is what's returned after.

- `?raw=1` — bypass cleaning and language filter, return everything raw.
- `?langs=en,es` — restrict to these languages (cleaning still applies).
- `?limit=20` — cap the total number returned.
- `SUBS_PER_LANG` env var — change the per-language cap (default `5`).

## Trailer System

The server resolves YouTube trailer keys from TMDB and serves a raw `<video>` player
page. **The server makes zero YouTube calls** — all YouTube interaction (InnerTube API
resolution + googlevideo media proxy) happens client-side in a Service Worker, using the
viewer's own IP. This bypasses YouTube's datacenter-IP bot gate entirely.

### How it works

1. **Server** (`GET /t/:id`): Queries TMDB's `/videos` endpoint for YouTube trailer keys.
   Returns the trailer list with `player_url` and `embed_url` for each.
2. **Player page** (`GET /p/:key`): Serves an HTML page with a raw `<video>` element and
   a trailer picker. The page registers a Service Worker.
3. **Service Worker** (`/sw.js`): The only component that talks to YouTube.
   - **Resolution** (`/yt-resolve?id=KEY`): 2-hop InnerTube call — ANDROID client gets
     `visitorData`, then VISIONOS client with that `visitorData` returns the full unlocked
     format list. Runs in the browser, so the viewer's residential IP is used (never blocked).
   - **Media proxy** (`/gv?u=URL`): Fetches googlevideo.com bytes with `mode: "no-cors"`
     (opaque response), piped straight to the `<video>` element. This defeats CORS and keeps
     the googlevideo session alive.
4. **Playback**: The `<video>` element plays the proxied stream directly — no embed iframe,
   no server proxy, no cookies, no API key.

### Trailer response shape

```json
{
  "id": "550",
  "count": 4,
  "best": { "key": "dfeUzm6KF4g", "name": "20th Anniversary Trailer", "type": "Trailer", "official": true },
  "player_url": "http://host/p/dfeUzm6KF4g",
  "stream_info": {
    "key": "dfeUzm6KF4g",
    "client": null,
    "video": null,
    "audio": null,
    "stream_url": null,
    "player_url": "http://host/p/dfeUzm6KF4g",
    "embed_url": "https://www.youtube-nocookie.com/embed/dfeUzm6KF4g?autoplay=1&rel=0&modestbranding=1"
  },
  "trailers": [
    { "key": "dfeUzm6KF4g", "site": "youtube", "name": "20th Anniversary Trailer", "type": "Trailer", "official": true }
  ]
}
```

The `client` field is always `null` — the server does not call YouTube. The `embed_url`
is provided as a fallback reference; actual playback uses the raw `<video>` + Service Worker.

## How it works

1. **TMDB id → IMDb id** via the TMDB API (`/3/movie/{id}/external_ids` or `/3/tv/{id}/external_ids`).
   Every subtitle API keys on IMDb, so this is the required first step. Uses `TMDB_API_KEY`.
2. **IMDb id → subtitle list** from the Stremio subtitle addon(s) you point `UPSTREAM_BASE` at.
   The server requests:
   - `{base}/subtitles/movie/{imdb}.json`
   - `{base}/subtitles/series/{imdb}:{season}:{episode}.json`
   and merges the `subtitles` arrays from every configured upstream.
3. **Normalize + filter** into the clean JSON above, with de-duplication by URL.

### Built-in keyless fallback

The default `UPSTREAM_BASE` sets **two** keyless sources that are merged:

| Source | Role | Notes |
|---|---|---|
| `opensubtitles-v3.strem.io` | Primary | Largest catalogue; no key, no daily cap, but shared-IP per-second throttling possible. |
| `subtitles.website/stremio` | **Fallback** | Independent Strapi infra — does **not** share OpenSubtitles' IP limiter. Serves when the primary is throttled. |

If the primary rate-limits, the fallback still returns subtitles. Both are keyless — no key required for either. Add more comma-separated sources to extend coverage.

## Configuration

All configuration is environment variables (copy `.env.example`):

| Var | Required | Description |
|---|---|---|
| `TMDB_API_KEY` | yes | TMDB v3 API key. **You provide this.** Used only for id mapping. |
| `UPSTREAM_BASE` | no | Override the built-in keyless sources. Defaults to `opensubtitles-v3.strem.io` + `subtitles.website/stremio`. Comma-separate to add more. |
| `TMDB_ACCESS_TOKEN` | no | TMDB v4 bearer token (alternative to `TMDB_API_KEY`). |
| `LANGS` | no | Default language filter, comma-separated ISO 639 codes. Empty (default) = **all languages**. Example: `en,es`. |
| `PORT` / `HOST` | no | `3000` / `0.0.0.0`. |
| `CACHE_TTL` / `TMDB_CACHE_TTL` | no | Response / id-mapping cache TTLs in seconds. |
| `TMDB_API_BASE` | no | Override the TMDB API base (useful for testing). |
| `UPSTREAM_TIMEOUT` | no | Upstream request timeout in ms. Default `20000`. |
| `SUBS_PER_LANG` | no | Top N subtitles kept per language. Default `5`. |

**You only need to set `TMDB_API_KEY`** — the subtitle sources are built into the code.

## Run locally

```bash
cp .env.example .env      # fill in your TMDB key
node server.js            # or: npm start
```

## Test

```bash
npm test
```

The test suite is fully offline: it spins up a mock TMDB endpoint and a mock upstream
addon so id-mapping, normalization, and the proxy guards are exercised without network.

## Pterodactyl deployment

- **Application**: Node.js, **Startup**: `node server.js`, **Port**: the port you set in `PORT`.
- **Env**: add only `TMDB_API_KEY` in the panel's environment variables. The subtitle sources
  are built into the code — no `UPSTREAM_BASE` needed. Do **not** commit `.env`.

## Notes

- The SubRanker repo ships several subtitle sources; this server keeps only the **keyless
  upstream-addon** path. Paid/keyed sources (OpenSubtitles official API, SubDL) are not used.
- Subtitle download URLs returned by upstream addons are passed through unchanged; use the
  `/d?u=` proxy for any external URL you want to fetch through the server.
