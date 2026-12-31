# atc-shortlink

Short links for applications: random codes or custom slugs, `301`/`302` redirects with expiry and click limits, a `+` preview page, click statistics without storing addresses, and QR codes as SVG or PNG from a built-in encoder. HTTP only; the public side runs on your short domain, the management API stays behind API keys.

Runtime dependencies: `fastify`, `@fastify/rate-limit`. Storage is SQLite via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set SHORTLINK_API_KEYS, PUBLIC_BASE_URL, HASH_SECRET
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-shortlink .
docker run -p 3006:3006 -v atc-shortlink-data:/data --env-file .env atc-shortlink
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **A link** is `code → url` with `permanent` (301 vs 302), `enabled`, `expiresAt`, `maxClicks`, `tags`, `note`, and counters. Its `status` is `active`, `disabled`, `expired` or `exhausted`; only `active` links redirect, the rest answer `410 Gone`.
- **Codes** are `CODE_LENGTH` random base62 characters or caller-chosen slugs (3–64 chars). Paths the service uses (`v1`, `health`, `metrics`, `qr`, …) are reserved.
- **Preview**: `/<code>+` is a script-free HTML page showing the destination, dates and QR before following. Not counted as a click.
- **Clicks** store time, referrer host, device class and `HMAC(HASH_SECRET, ip + user agent)`; never the address or agent. Bot-like agents are logged as `bot`, do not increment the counter and do not consume `maxClicks`.
- **QR**: `/<code>/qr` (public, SVG or PNG) and `/v1/qr?text=` (any text, up to 213 bytes). Strong ETag, one-day cache.
- **Keys** are `id:secret[:role]`; the id becomes `createdBy`. The platform roles `read`, `write`, `readwrite` (default), `admin` (does everything `readwrite` does); a key without the role gets `403 FORBIDDEN` before the body is validated.

## Boundaries

**Purpose:** short URLs with click tracking.

**Responsibilities:** create/manage links; redirect; click counting; expiry and max-click limits; QR codes.

**Non-responsibilities:** not an analytics platform — click counts only, no referrer/funnel analysis. The max-click limit is enforced by an atomic conditional SQL `UPDATE`, not a read-then-write check — safe under concurrent hits on the same code, including across separate processes/connections sharing the database (see "Scaling model" below). Not a general redirect/proxy service beyond its own link table.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database, cached 10 s); service identity (version, API version, capabilities, schema version, service-core version, `hosts`: every host a link may be served on, the `PUBLIC_BASE_URL` host first). |
| GET | `/:code` | none | Redirect (`302`, or `301` when permanent), or the password form / interstitial page. `404` unknown, `410` gone. |
| HEAD | `/:code` | none | What `GET` would answer, without counting a click or setting a cookie. |
| POST | `/:code` | none | Password form submit (`password`, urlencoded); `303` to the destination, `401` wrong; `PASSWORD_RATE_LIMIT_MAX` per address and link per 15 min, within `REDIRECT_RATE_LIMIT_MAX`. |
| GET | `/:code+` | none | Preview page. |
| GET | `/:code/qr` | none | QR of the short URL, `format=svg|png`, `scale=1..20`, `margin=0..8`. Active links only. |
| GET | `/robots.txt` | none | Disallow all. |
| POST | `/v1/links` | write | `{ url, slug?, permanent?, expiresAt?, maxClicks?, tags?, note?, utm?, utmParams?, targets?, domain?, password?, interstitial?, webhookUrl?, dedupe? }` → `201 { link }`, or `200 { link, deduplicated: true }`. |
| POST | `/v1/links/batch` | write | `{ links: [ …same items… ] }` (1–500; every field of `POST /v1/links`, one shared schema) → `200 { created, failed, results: [{ index, link } \| { index, error: { code, message } }] }`; each item succeeds or fails on its own. |
| GET | `/v1/links` | read | Newest first; `q`, `tag`, `status`, `createdBy`, `domain`, `limit` ≤ 200, `cursor`. |
| GET / PATCH / DELETE | `/v1/links/:code` | read / write / write | Read; edit any subset (`expiresAt`/`maxClicks` accept `null`); delete. |
| GET | `/v1/links/:code/stats` | read | `days` (default 30): totals, unique visitors, bots, per day, referrers, devices, targets, countries, recent. |
| GET | `/v1/links/:code/clicks/export` | read | Raw clicks streamed as `format=csv|ndjson`, `from`/`to` (ISO 8601, `to` exclusive); download headers. |
| GET | `/v1/links/:code/qr` | read | QR for any link, also disabled ones. |
| GET | `/v1/qr` | read | `text=` → QR image. |
| GET | `/v1/stats` | read | `days` (default 7): link counts, clicks in window, top links (raw and rolled-up days), clicks per domain. |
| GET | `/metrics` | read | Prometheus text. |

Error codes: `VALIDATION_FAILED`, `SLUG_RESERVED`, `INVALID_URL`, `HOST_BLOCKED`, `URL_UNSAFE`, `INVALID_EXPIRY`, `QR_TOO_LONG`, `INVALID_CURSOR`, `INVALID_UTM`, `INVALID_TARGETS`, `DOMAIN_NOT_ALLOWED`, `INVALID_PASSWORD`, `INVALID_WEBHOOK_URL`, `WEBHOOKS_DISABLED`, `INVALID_RANGE` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `LINK_NOT_FOUND`, `NOT_FOUND` (404); `SLUG_TAKEN`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `LINK_GONE` (410); `RATE_LIMITED` (429); `URL_CHECK_UNAVAILABLE` (503). Full contract: [openapi.yaml](openapi.yaml).

### From a backend

```js
const res = await fetch(`${process.env.SHORTLINK_URL}/v1/links`, {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.SHORTLINK_API_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({ url: longUrl, tags: ['invoice'], expiresAt: new Date(Date.now() + 30 * 864e5).toISOString() }),
});
const { link } = await res.json();
// link.shortUrl → put in the SMS; link.qrUrl + '?format=png&scale=6' → put on the PDF
```

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`.
- `POST /v1/links` and `POST /v1/links/batch` honour `Idempotency-Key`: a repeat with the same key (per API key and caller, 24 h) replays the first 2xx answer with `Idempotent-Replayed: true` instead of creating again; the same key with another body is `409 IDEMPOTENCY_MISMATCH`.
- Link codes are natural keys chosen by people or generated short codes; they are not in the platform's `<prefix>_<time><random>` id format by design (they are part of public URLs).

## Link options

| Option | Effect |
|---|---|
| `utm: "passthrough" \| "strip" \| "fixed"`, `utmParams` | `passthrough` (default) copies `utm_*` parameters of the visit onto the destination; `strip` removes `utm_*` from it; `fixed` replaces them with `utmParams` (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id`). |
| `targets: [{ match: { country?, device?, lang? }, url, weight? }]` | Up to 20. A target matches when every listed criterion fits: country from the gateway's `X-Geo-Country` header, device class from the `User-Agent`, primary language of `Accept-Language`. Matching targets share the traffic by `weight` (1-100, default 100); below 100 in total, the rest goes to the link's `url`, which is also the fallback when nothing matches. A weighted draw sets `sl_ab` (random key, `AB_COOKIE_DAYS`) so a visitor keeps their variant. Clicks record `targetIndex`; stats show `byTarget` and `byCountry`. |
| `domain` | A host from `PUBLIC_HOSTS` (or the `PUBLIC_BASE_URL` host = none). The link answers only on that host; `shortUrl`, `previewUrl` and `qrUrl` use it; `/v1/stats` reports `byDomain` (each click counts for the host it was served on, so moving a link keeps its history where it was), `/v1/links` filters by `domain`. |
| `password` | 4-200 characters, stored as an scrypt hash, never returned (`passwordProtected: true`). `GET /:code` answers a script-free form; `POST /:code` checks it and counts the click. `null` removes it. |
| `interstitial: true` | The visit is counted and a page shows the destination with a continue link, forwarding after `INTERSTITIAL_SECONDS`. |
| `webhookUrl` | Clicks are POSTed in batches every `CLICK_WEBHOOK_FLUSH_MS`, signed `x-shortlink-signature: t=…,v2=…` (HMAC-SHA256 with `CLICK_WEBHOOK_SECRET` over `"<t>.POST\n<path?query>\n<body>"`). https only, host in `CLICK_WEBHOOK_ALLOWED_HOSTS`, resolved to public addresses before each delivery. The queue is in SQLite, so a restart delivers what was waiting (at least once; each event carries its `seq`). Retryable failures back off (`CLICK_WEBHOOK_FLUSH_MS × 2^attempt`, at most 5 min) for up to 5 attempts, then the batch is dropped; above 5000 queued events per URL the oldest are dropped. Both are counted. |
| `dedupe: true` (create only) | An active link with the same normalised `url` on the same `domain` is returned (`200`, `deduplicated: true`) instead of a new code. |

Every target url passes the same checks as `url` (scheme, credentials, own hosts, `BLOCKED_HOSTS`, Safe Browsing).

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md).

## Configuration

All settings come from environment variables and are validated at startup. See [.env.example](.env.example). Required: `SHORTLINK_API_KEYS`, `PUBLIC_BASE_URL` (public origin of the short domain), `HASH_SECRET` (≥ 32 chars).

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`; `30s` and the other duration forms are accepted) is how long the audit backlog may keep being delivered after SIGTERM. The force-exit budget is 5 000 + `SAFE_BROWSING_TIMEOUT_MS` + `CLICK_FLUSH_MS` + `CLICK_WEBHOOK_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 = 24 000 ms by default; PM2's `kill_timeout` (30 000) must stay above it, see [docs/READINESS.md](docs/READINESS.md).

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_HOSTS` | empty | Extra hosts links may be served on (`domain`), comma separated. |
| `AB_COOKIE_DAYS` | `30` | Lifetime of the `sl_ab` cookie (1-365 days). |
| `INTERSTITIAL_SECONDS` | `5` | Interstitial auto-forward delay (0-60; 0 = continue link only). |
| `PASSWORD_RATE_LIMIT_MAX` | `10` | Password attempts per address and link per 15 minutes. |
| `SAFE_BROWSING_FAIL_CLOSED` | `false` | Refuse writes (`503 URL_CHECK_UNAVAILABLE`) when Safe Browsing cannot be asked. |
| `ALLOW_INSECURE_URLS` | `false` | Local installs: http `PUBLIC_BASE_URL` and webhook URLs, webhook receivers on private addresses. |
| `CLICK_WEBHOOK_SECRET` | empty | Enables click webhooks; ≥ 32 characters. |
| `CLICK_WEBHOOK_ALLOWED_HOSTS` | empty | Required with the secret: hosts webhook URLs may use (exact or subdomain). |
| `CLICK_WEBHOOK_FLUSH_MS` | `5000` | Batch interval (200-300000); also the retry backoff base. |
| `CLICK_WEBHOOK_TIMEOUT_MS` | `5000` | Per-delivery timeout, address lookup included (500-30000); part of the shutdown budget. |

Behind a reverse proxy list its address in `TRUSTED_PROXIES`; deny `/v1/` and `/metrics` on the public domain if the management API should not be reachable from the internet.

## Security notes

- Destination URLs must be absolute `http(s)`, without credentials, not the service's own host, not in `BLOCKED_HOSTS`. Hosts are compared and stored in one spelling (lower case, punycode, no trailing dot), so `EVIL.com.` is `evil.com`; a `BLOCKED_HOSTS` entry that is no host name stops the start. The service never fetches destinations.
- A destination on the service's own host (`PUBLIC_BASE_URL`) is refused as a loop; list any other name the service answers on (an internal hostname, a second domain) in `BLOCKED_HOSTS` to refuse those too.
- Optional malicious-URL check: with `SAFE_BROWSING_API_KEY` set, every new or changed destination (single, batch, `PATCH`) is looked up in the Google Safe Browsing Lookup API (v4: malware, social engineering, unwanted software) and refused with `400 URL_UNSAFE`. The check is fail-open by default: a timeout (`SAFE_BROWSING_TIMEOUT_MS`, default 3000) or API error accepts the URL and logs it, counted in `shortlink_safe_browsing_failures_total`; with `SAFE_BROWSING_FAIL_CLOSED=true` the write is refused with `503 URL_CHECK_UNAVAILABLE` instead. Target urls are checked too, however many a batch holds (500 per lookup, all lookups within one timeout). The destination URLs are sent to Google; leave the key empty if that is not acceptable. Links created earlier are not rechecked.
- Redirect targets come only from the database; the `Location` header is never built from request input.
- Password and interstitial pages have no script at all (`default-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `no-store`); the password page sets no `form-action`, because browsers apply it to the redirect after the form too; passwords are scrypt hashes compared in constant time, never logged and recorded in audit events as `[set]`; password attempts are rate limited per address and link.
- A link with a `domain` is unreachable through any other host, so a code cannot be borrowed across domains.
- Click webhooks: https only (unless `ALLOW_INSECURE_URLS`), host allowlist checked when the link is saved, public-address resolution checked and pinned before every delivery (no DNS rebinding), bounded queues.
- Preview and QR responses carry strict `Content-Security-Policy` (`default-src 'none'`, QR SVG sandboxed); all responses `X-Content-Type-Options: nosniff`; API responses `Cache-Control: no-store`.
- Public side rate limited per address, API per key; keys compared in constant time; unknown fields rejected; bodies capped at `BODY_LIMIT`.
- Visitor addresses are never stored (keyed hash only); referrers are reduced to a host; the only cookie is `sl_ab` (a random key, HttpOnly, SameSite=Lax, Secure on https), set only by links with a weighted split.
- Container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config` | `src/config.js` | Validated environment |
| `Database` | `src/db.js` | SQLite connection, migrations, transactions |
| `LinkStore`, `ClickStore`, `WebhookQueueStore` | `src/store/` | Persistence, aggregates, the durable click webhook queue |
| `LinkService`, `Cursor` | `src/domain/link-service.js` | Create (single and batch), update, list, follow, statistics |
| `UrlReputation` | `src/domain/url-reputation.js` | Optional Safe Browsing lookup, fail-open or fail-closed |
| `LinkRouter` | `src/domain/link-router.js` | Targets, weighted sticky A/B choice, UTM modes, `Accept-Language` |
| `PasswordHasher` | `src/domain/password-hasher.js` | scrypt hashes for protected links |
| `ClickWebhooks` | `src/domain/click-webhooks.js` | Batched, signed click webhook delivery with backoff, cap and SSRF checks |
| `Slug`, `Visitor`, `LinkError` | `src/domain/` | Codes and reserved words, visitor hashing and device classes, errors |
| `QrCode`, `PngEncoder` | `src/qr/qr-code.js` | QR encoder (ISO/IEC 18004, level M, v1–10), grayscale PNG writer |
| `ShortlinkApi`, `ApiKeyAuth`, `Schemas`, `Views`, `PreviewPage`, `GatePage`, `ClickExport` | `src/http/` | Fastify routes, roles, shapes, preview, password and interstitial HTML, CSV/NDJSON export |
| `Maintenance` | `src/maintenance.js` | Hourly click-log retention |

## Out of scope by design

- TLS certificates for `PUBLIC_HOSTS`: terminate them at the reverse proxy; this service only matches the host name.
- Own geolocation: the country comes from the gateway's `X-Geo-Country` header (`geo: true` on the route); without it country targeting never matches. No GeoIP database here, no addresses stored.
- Per-user access control beyond one shared link password: put such links behind your application, which then calls this service.
- Guaranteed webhook delivery: click webhooks are best effort (bounded retries, bounded queue); export the clicks for a complete record.
- QR codes above 213 bytes, logos or colours: shorten first, style the SVG downstream.

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process owns one SQLite file (`instances: 1`). Every write path, including the public redirect
path, stays consistent across any number of connections or processes sharing that file — `maxClicks`
enforcement is one atomic conditional `UPDATE`
(`clicks = clicks + 1 ... WHERE ... clicks < max_clicks`), not a read-then-decide-then-write, so a
link with `maxClicks = N` can never accumulate more than `N` successful redirects no matter how many
processes are serving it concurrently. This is SQLite's own write serialization doing the work, not
a process-local lock. See [docs/READINESS.md](docs/READINESS.md) for the full contract and the
real cross-connection concurrency tests that prove it.

## Observability

Requests are logged with `reqId` (accepts or generates `X-Request-Id`) and `traceId`/`spanId` (a
trusted inbound `traceparent`, gated on `TRUSTED_PROXIES`, continues the caller's trace with a fresh
span-id for this hop; see [OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md)). `/health` is a static check; `/ready` pings the database, cached for 10s, and
never mutates state. `/metrics` numbers are all live database reads, so they don't reset on restart
or diverge between processes. See [docs/READINESS.md](docs/READINESS.md) for the full contract.

Click webhooks (with `CLICK_WEBHOOK_SECRET`): `shortlink_click_webhook_events_total{result="delivered|retried|failed|dropped"}` (process counters, reset on restart) and `shortlink_click_webhook_pending` (read from the queue table); a rising `failed` or `dropped` means a receiver is down or too slow, a rising `retried` that a receiver is flapping.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The only state to protect is the SQLite file at `DB_PATH` (default `./data/shortlink.db`, plus its
WAL sidecars while running). Use `stack backup`/`stack restore` from the workspace root (see
`atc-stack/docs/UPGRADE.md`) to snapshot and restore this consistently alongside the rest of the stack.
On every start, before applying a pending migration to an existing database, the service itself
also snapshots the file to `DB_PATH.pre-v<N>-<timestamp>` (directory overridable with
`DB_BACKUP_DIR`) — a manual last resort if `stack restore` is unavailable; migrations reapply
automatically on start either way.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade) and run the previous
version of this service against it. See [docs/READINESS.md](docs/READINESS.md) for the full
contract.

## License

MIT, see [LICENSE](LICENSE).
