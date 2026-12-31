# Subtitles API

A small, **dependency-free Node.js** server that serves subtitle lists keyed by **TMDB id or IMDb id**.
Built from the SubRanker architecture (upstream Stremio subtitle addons) but exposed as a
clean HTTP API for a Pterodactyl panel — no build step, no native modules, `node server.js` is enough.

No paid sources, no subtitle API keys: the two keyless subtitle sources are built into the
code. The only key needed is `TMDB_API_KEY`, which is for TMDB→IMDb id mapping, not for subtitles.

## Endpoints

| Route | Description |
|---|---|
| `GET /m/:id` | Movie subtitles — `:id` is a TMDB id (`550`) **or** an IMDb id (`tt0137523`) |
| `GET /s/:id/:season/:episode` | Episode subtitles — `:id` is a TMDB id **or** an IMDb id |
| `GET /t/:id` | Trailer list (movie + TV) — returns JSON with stream + player URLs |
| `GET /t/m/:id` | Trailer list — **movie only** (disambiguates same TMDB id as movie vs series) |
| `GET /t/s/:id` | Trailer list — **series only** (forces the TV namespace) |
| `GET /p/:id` | Built-in "just play" trailer player page (adaptive, no controls) |
| `GET /p/m/:id` | Player page — movie only (same kind filter as `/t/m/`) |
| `GET /p/s/:id` | Player page — series only (same kind filter as `/t/s/`) |
| `GET /y/:key` | DASH manifest for a YouTube video key (adaptive bitrate) |
| `GET /y?u=URL` | SSRF-guarded YouTube/Google segment proxy |
| `POST /mute?key=...` | Mute a stream (host-site control) |
| `POST /unmute?key=...` | Unmute a stream (host-site control) |
| `GET /state?key=...` | Current mute state (player polls this) |
| `GET /health` | Liveness check → `{ "ok": true }` |
| `GET /d?u=URL` | Generic SSRF-guarded subtitle proxy |

### Query params (on `/m` and `/s`)

- `?langs=en,es` — filter **and** sort by language (default: **all languages**, no filter)
- `?raw=1` — return everything unfiltered (no cleaning, no language filter)
- `?limit=20` — cap the number of results
- `?redirect=1` — `302` redirect to the best subtitle URL instead of returning JSON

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
| `YTDLP_PATH` | no | Path to yt-dlp binary. Auto-downloaded to `./deps/yt-dlp` if missing. |
| `BGUTIL_POT_PATH` | no | Path to bgutil-pot binary. Auto-downloaded to `./deps/bgutil-pot` if missing. |
| `POT_PROVIDER_URL` | no | URL of the bgutil PO-token sidecar. Auto-started on port 4416. |
| `YTDLP_TIMEOUT` | no | yt-dlp extraction timeout in ms. Default `30000`. |
| `YTDLP_COOKIES` | no | Path to a Netscape `cookies.txt` for YouTube. Bypasses YouTube's bot-check on datacenter IPs (PO tokens alone don't help when login is required). Leave empty if not needed. |
| `AUTO_PROVISION` | no | Set to `0` to skip auto-download of yt-dlp + bgutil-pot. Default on. |
| `DEPS_DIR` | no | Directory for auto-downloaded binaries. Default `./deps`. |

**You only need to set `TMDB_API_KEY`** for subtitles. **Trailers additionally need
yt-dlp + the bgutil sidecar** (see the Trailers section below).

## Trailers (adaptive streaming, "just play")

The server also serves movie and TV trailers as **adaptive-bitrate streams** — no
quality controls, the player just plays and adapts automatically.

- **`GET /t/:id`** — returns the trailer list as JSON. Each entry has the YouTube/Vimeo
  key, name, type, and an `embed_url`. The response also includes `stream_url` (the
  DASH manifest) and `player_url` (the built-in player page) for the best trailer.
  **Note:** a bare TMDB id may exist in both the movie and series namespaces. Use
  `/t/m/:id` or `/t/s/:id` to force a specific namespace and avoid ambiguity.
- **`GET /t/m/:id`** / **`GET /t/s/:id`** — trailer list **forced to the movie** or
  **series** namespace. Same response shape as `/t/:id`, with `kind_filter` set to
  `"movie"` or `"series"`. Use these when the same numeric TMDB id exists as both a
  movie and a series.
- **`GET /p/:id`** — a built-in player page. It loads dash.js, fetches the DASH
  manifest, and **just plays** — adaptive quality, no quality picker. Ideal to embed
  in your host site. `/p/m/:id` and `/p/s/:id` apply the same movie/series filter.
- **`GET /y/:key`** — the DASH manifest for a YouTube video key. Built from YouTube's
  InnerTube API (ANDROID client, no key needed) and proxied through the server so the
  browser can fetch every segment.
- **`GET /y?u=URL`** — segment proxy. Rewrites all media URLs in the manifest to route
  through here. SSRF-guarded to YouTube/Google hosts only.

**Mute control (from your host site):** the player starts muted (so autoplay is allowed)
and polls `/state?key=...` every second. Your host site toggles mute with POST:

```
POST /mute?key=<videoKey>     → mute the stream
POST /unmute?key=<videoKey>   → unmute the stream
GET  /state?key=<videoKey>    → { "muted": true|false }
```

### How streaming works

1. `GET /t/:id` resolves the id (TMDB or IMDb) via TMDB, finds the best trailer, and
   returns its YouTube key. Each YouTube trailer is **probed with yt-dlp** and the
   first one that returns playable formats is used — IP-blocked videos (YouTube
   bot-check on datacenter IPs) are automatically skipped.
2. `GET /p/:id` (or your own player pointed at `/y/:key`) fetches the DASH manifest.
3. The server calls **yt-dlp** to extract the adaptive format URLs. yt-dlp handles
   YouTube's **PO token** (Proof-of-Origin) attestation wall via the **bgutil
   sidecar**, and returns deciphered, directly-playable stream URLs. HLS playlist
   (M3U8) formats are filtered out so dash.js only gets direct fMP4/webm segments.
4. The server builds a **DASH MPD manifest** with separate video + audio representations
   at multiple bitrates, rewrites every segment URL to `/y?u=...`, and dash.js picks the
   highest quality it can sustain — **adaptive, no control**.

> **Note:** YouTube now requires PO tokens for all InnerTube clients, so raw InnerTube
> calls fail (400/403/UNPLAYABLE). yt-dlp + bgutil is the reliable path that solves this.
>
> **Note on datacenter IPs:** Some trailer videos are IP-blocked by YouTube on
> datacenter/server IPs (bot-check that requires login). PO tokens don't bypass this.
> If a trailer shows a player error, export your browser's YouTube cookies to a
> Netscape `cookies.txt` file and set `YTDLP_COOKIES` to its path.

### Self-provisioning (zero setup)

**Trailers work out of the box.** On first startup, the server automatically downloads
everything it needs into `./deps/`:

- **yt-dlp** — standalone PyInstaller binary (bundles Python, no install needed)
- **bgutil-pot** — Rust single binary (no Docker, no Node runtime, no canvas)
- **bgutil plugin** — extracted to `./deps/plugins/`

It then starts the `bgutil-pot` HTTP sidecar on `127.0.0.1:4416` as a child process.
yt-dlp finds the plugin via `--plugin-dirs` and calls the sidecar automatically. No
Docker, no Python, no npm, no manual steps.

Set `AUTO_PROVISION=0` to skip auto-download (useful if you pre-install binaries or want
to manage them yourself). The server still starts immediately — subtitles work regardless;
trailers just 502 until the binaries are available.

## Run locally

```bash
cp .env.example .env      # fill in your TMDB key + an upstream addon URL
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
- **Env**: add only `TMDB_API_KEY` in the panel's environment variables. The subtitle sources
  are built into the code — no `UPSTREAM_BASE` needed. Do **not** commit `.env`.
- **Trailers**: **zero extra setup.** The server auto-downloads yt-dlp + bgutil-pot into
  `./deps/` on first startup and starts the POT sidecar automatically. No Docker, no Python,
  no manual install. The server needs outbound internet access to GitHub on first boot to
  download the binaries (one-time, ~90 MB total).

## Notes

- The SubRanker repo ships several subtitle sources; this server keeps only the **keyless
  upstream-addon** path. Paid/keyed sources (OpenSubtitles official API, SubDL) are not used.
- Subtitle download URLs returned by upstream addons are passed through unchanged; use the
  `/d?u=` proxy for any external URL you want to fetch through the server.
