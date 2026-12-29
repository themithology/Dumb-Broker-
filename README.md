# Subtitles API

A small, **dependency-free Node.js** server that serves subtitle lists keyed by **TMDB id**.
Built from the SubRanker architecture (upstream Stremio subtitle addons) but exposed as a
clean HTTP API for a Pterodactyl panel — no build step, no native modules, `node server.js` is enough.

## Endpoints

| Route | Description |
|---|---|
| `GET /m/:tmdbId` | Movie subtitles for a TMDB movie id |
| `GET /s/:tmdbId/:season/:episode` | Episode subtitles for a TMDB series id |
| `GET /health` | Liveness check → `{ "ok": true }` |
| `GET /os/:fileId.srt` | Lazy OpenSubtitles download proxy (when a key is set) |
| `GET /d?u=URL` | Generic SSRF-guarded subtitle proxy |

### Query params (on `/m` and `/s`)

- `?langs=en,es` — filter **and** sort by language (default from `LANGS`)
- `?all=1` — ignore the language filter, return everything
- `?limit=20` — cap the number of results
- `?redirect=1` — `302` redirect to the best subtitle URL instead of returning JSON

### Response shape

```json
{
  "tmdb_id": 550,
  "imdb_id": "tt0133093",
  "type": "movie",
  "season": null,
  "episode": null,
  "count": 1,
  "failed_upstreams": [],
  "subtitles": [
    {
      "id": "opensubtitles:12345",
      "url": "https://api.opensubtitles.com/...",
      "lang": "en",
      "release": "BluRay.x264",
      "fileName": "movie.en.srt",
      "source": "opensubtitles"
    }
  ]
}
```

## How it works

1. **TMDB id → IMDb id** via the TMDB API (`/3/movie/{id}/external_ids` or `/3/tv/{id}/external_ids`).
   Every subtitle API keys on IMDb, so this is the required first step.
2. **IMDb id → subtitle list** from a Stremio subtitle addon you point `UPSTREAM_BASE` at.
   The server requests:
   - `{base}/subtitles/movie/{imdb}.json`
   - `{base}/subtitles/series/{imdb}:{season}:{episode}.json`
   and merges the `subtitles` arrays from every configured upstream.
3. **Normalize + filter** into the clean JSON above, with de-duplication by URL.

Optionally, **OpenSubtitles** (official API) is used as a second source. Its URLs are
served through the `/os/:fileId.srt` proxy so the download quota is only spent on real fetches.

## Configuration

All configuration is environment variables (copy `.env.example`):

| Var | Required | Description |
|---|---|---|
| `TMDB_API_KEY` | yes | TMDB v3 API key. **You provide this.** |
| `UPSTREAM_BASE` | yes | One or more Stremio subtitle addon base URLs (no `/manifest.json`). Comma-separated. |
| `TMDB_ACCESS_TOKEN` | no | TMDB v4 bearer token (alternative to `TMDB_API_KEY`). |
| `OPENSUBTITLES_API_KEY` | no | Enables the OpenSubtitles source + `/os/` proxy. |
| `LANGS` | no | Default language filter, comma-separated ISO 639 codes. Default `en`. |
| `PORT` / `HOST` | no | `3000` / `0.0.0.0`. |
| `PUBLIC_URL` | no | Public base URL, needed so `/os/` links work behind a panel/proxy. |
| `CACHE_TTL` / `TMDB_CACHE_TTL` | no | Response / id-mapping cache TTLs in seconds. |
| `TMDB_API_BASE` | no | Override the TMDB API base (useful for testing). |

## Run locally

```bash
cp .env.example .env      # fill in your keys
node server.js            # or: npm start
# dev: npm run dev
```

## Test

```bash
npm test
```

The test suite is fully offline: it spins up a mock TMDB endpoint and a mock upstream
addon so id-mapping, normalization, and the proxy guards are exercised without network.

## Pterodactyl deployment

- **Application**: Node.js, **Startup**: `node server.js`, **Port**: the port you set in `PORT`.
- **Env**: add `TMDB_API_KEY`, `UPSTREAM_BASE`, and (optionally) `OPENSUBTITLES_API_KEY`
  in the panel's environment variables. Do **not** commit `.env`.
- `PUBLIC_URL` should be the public URL of your app so the `/os/` download links resolve.

## Notes

- Sources live in the SubRanker repo as: **OpenSubtitles** (V3 keyless + official keyed),
  **SubDL** (keyed, anime), and the generic **upstream Stremio addon** proxy. This server
  implements the keyless *upstream addon* path plus OpenSubtitles (official keyed).
- Subtitle download URLs returned by upstream addons are passed through unchanged; use the
  `/d?u=` proxy for any external URL you want to fetch through the server.
