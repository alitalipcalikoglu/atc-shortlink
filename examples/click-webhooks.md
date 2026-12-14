# Click webhooks

A link with a `webhookUrl` reports its clicks to your endpoint in signed batches.

## Configure the service

```
CLICK_WEBHOOK_SECRET=<openssl rand -hex 32>
CLICK_WEBHOOK_ALLOWED_HOSTS=hooks.myapp.example
CLICK_WEBHOOK_FLUSH_MS=5000
CLICK_WEBHOOK_TIMEOUT_MS=5000
```

Without the secret, a `webhookUrl` is refused with `400 WEBHOOKS_DISABLED`.

## Scenario: track clicks of a campaign link in your app

```bash
slcurl -X POST $SL/v1/links -d '{ "url": "https://shop.example/sale", "slug": "sale", "webhookUrl": "https://hooks.myapp.example/shortlink?tenant=42" }'
```

Every `CLICK_WEBHOOK_FLUSH_MS` the service POSTs the clicks collected since the last flush, at most 500 per request, one request per URL:

```
POST /shortlink?tenant=42
content-type: application/json
x-shortlink-signature: t=1765620000,v2=5c1e…

{"events":[{"seq":1042,"code":"sale","at":"2026-12-13T10:00:00.120Z","domain":null,"device":"mobile","referrer":"instagram.com","country":"TR","targetIndex":null,"visitor":"9f2c…"}]}
```

Bots are reported too (`device: "bot"`), like in the click log. `seq` is the event's position in the service's queue: increasing per URL, unique per instance.

## Verify the signature

`v2` is HMAC-SHA256 with the secret over `"<t>.POST\n<path?query>\n<raw body>"`, hex encoded. The path includes the query string exactly as in `webhookUrl`.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, header, path, rawBody) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.POST\n${path}\n${rawBody}`).digest();
  const given = Buffer.from(parts.v2 ?? '', 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Verify against the raw body bytes, before parsing JSON.

## Delivery rules

- https only (`ALLOW_INSECURE_URLS=true` allows http and private addresses for local installs), no credentials in the URL, host in `CLICK_WEBHOOK_ALLOWED_HOSTS` (exact or subdomain): checked when the link is saved (`400 INVALID_WEBHOOK_URL`).
- Before every delivery the host is resolved and must have public addresses only; the vetted address is used for the connection, so DNS rebinding cannot redirect it. The lookup counts against `CLICK_WEBHOOK_TIMEOUT_MS`: a resolver that does not answer in time fails the delivery as a retryable timeout and nothing is sent.
- The queue lives in the SQLite database (`click_webhook_events`), not in memory: a restart or crash delivers what was waiting. On shutdown one last round is attempted (`CLICK_WEBHOOK_TIMEOUT_MS`, part of the shutdown budget); what it does not deliver stays queued.
- A retryable failure (timeout, network error, 408/425/429/5xx) keeps the batch and pauses that URL for `CLICK_WEBHOOK_FLUSH_MS × 2^attempt` (at most 5 minutes): with the default 5 s that is 10 s, 20 s, 40 s, 80 s. After 5 attempts the batch is dropped; any other failure drops it at once (`failed`).
- Drop policy: at each flush a URL keeps at most 5000 queued events; the oldest beyond that are deleted (`dropped`). A receiver that is down for long loses its oldest clicks first, never the newest. Use the [click export](click-export.md) for a complete record.
- Metrics: `shortlink_click_webhook_events_total{result="delivered|retried|failed|dropped"}` and `shortlink_click_webhook_pending`.

## Pitfalls

- Answer with any 2xx quickly; the body is ignored.
- Delivery is at least once: a batch that timed out on our side, or a crash right after your 2xx, sends the same events again. Drop repeats by `seq`.
- `PATCH { "webhookUrl": null }` stops the reports for that link; queued events are still delivered.
