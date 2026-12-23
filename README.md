# Xtream JSON API

Tiny JSON-only API server for Xtream Codes catalogues. Zero npm dependencies — just Node.js >= 18.

Fetches the live-stream catalogue from any Xtream Codes provider and serves it as clean JSON, with optional residential-proxy routing so the Xtream server sees a residential IP.

## Routes

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Server status + Xtream config summary |
| GET | `/channels` | All channels as JSON |
| GET | `/channels?q=sports` | Case-insensitive name filter |
| GET | `/channels?group=News` | Exact group filter |
| GET | `/channels?limit=50&offset=100` | Pagination |
| GET | `/channel/:id` | Single channel (name, group, logo, playable URL) |
| GET | `/groups` | All group names + channel counts |

CORS is wide open (`Access-Control-Allow-Origin: *`).

## Install

```bash
# No npm install needed — the script has zero dependencies.
node server.mjs
```

Or with the npm scripts:

```bash
npm start      # production
npm run dev    # auto-reload on file changes (Node 18+)
```

## Configure

The server reads credentials from **one** of these sources, in priority order:

### 1. `admin-settings.json` beside the script

Easiest when you already exported settings from the main admin panel. Copy `admin-settings.example.json` to `admin-settings.json` and fill in your Xtream account + (optional) residential proxy:

```json
{
  "activeXtreamId": "primary",
  "xtreamAccounts": [
    {
      "id": "primary",
      "label": "Primary account",
      "host": "http://line.example.com:80",
      "username": "your_username",
      "password": "your_password",
      "output": "m3u8"
    }
  ],
  "activeProxyId": null,
  "proxies": []
}
```

### 2. `ADMIN_SETTINGS_PATH` env var

Point at a settings file anywhere on disk — ideal for Docker / Coolify with a persistent volume.

```bash
ADMIN_SETTINGS_PATH=/data/admin-settings.json node server.mjs
```

### 3. Environment variables

The simplest option for one-off runs. Copy `.env.example` → `.env` and fill it in, or pass them inline:

```bash
XTREAM_HOST=http://line.example.com:80 \
XTREAM_USERNAME=user \
XTREAM_PASSWORD=pass \
XTREAM_HTTP_PROXY=http://proxyuser:proxypass@residential.vendor.com:8000 \
node server.mjs
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `XTREAM_HOST` | — | Xtream provider URL (no trailing slash) |
| `XTREAM_USERNAME` | — | Xtream username |
| `XTREAM_PASSWORD` | — | Xtream password |
| `XTREAM_OUTPUT` | `m3u8` | `m3u8` (HLS) or `ts` (MPEG-TS) |
| `XTREAM_HTTP_PROXY` | — | Residential forward proxy URL |
| `ADMIN_SETTINGS_PATH` | `./admin-settings.json` | Override settings file path |
| `PORT` | `3001` | Listen port |

## Docker

```bash
docker build -t xtream-json-api .
docker run -d --name api \
  -p 3001:3001 \
  -e XTREAM_HOST=http://line.example.com:80 \
  -e XTREAM_USERNAME=user \
  -e XTREAM_PASSWORD=pass \
  xtream-json-api
```

Or with Compose:

```bash
cp .env.example .env
# edit .env
docker compose up -d
```

Settings-file mode under Compose: drop your `admin-settings.json` into `./data/` — it's mounted at `/data/` inside the container and `ADMIN_SETTINGS_PATH` already points at it.

## Example responses

```bash
curl http://localhost:3001/health
# { "ok": true, "xtreamHost": "http://line.example.com:80", "viaProxy": false, "cached": false }

curl 'http://localhost:3001/channels?q=ary&limit=3'
# {
#   "total": 42,
#   "offset": 0,
#   "limit": 3,
#   "items": [
#     {
#       "id": "ary-news-12345",
#       "name": "ARY News",
#       "group": "PK News",
#       "logo": "https://.../ary-news.png",
#       "url": "http://line.example.com:80/live/user/pass/12345.m3u8"
#     }
#   ]
# }

curl http://localhost:3001/groups
# { "total": 5240, "groups": [ { "name": "PK | Sports", "count": 42 }, ... ] }

curl http://localhost:3001/channel/ary-news-12345
# { "id": "...", "name": "ARY News", "group": "...", "logo": "...", "url": "..." }
```

## Notes

- The catalogue is fetched once and cached in memory for 6 hours. Restart the process to force a refresh.
- The `url` field in channel records is a **direct** Xtream stream URL — playable only from allowed IPs. If your Xtream provider IP-locks streams, run this behind the same residential proxy as `XTREAM_HTTP_PROXY`, or add your own signed-URL gateway.
- The residential proxy is used for the catalogue fetch (so the Xtream auth sees a residential IP). Stream segment bytes bypass the proxy by default — this script does not relay stream segments. Clients hit the Xtream `url` directly.
- No HTTPS inbound. Front with Caddy / nginx / Cloudflare if you need TLS.

## License

MIT
