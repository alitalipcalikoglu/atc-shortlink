# Targeting and A/B splits

`targets` sends a visit to another URL depending on who is visiting, and splits traffic by weight. The link's own `url` is the fallback.

```json
{ "match": { "country": "TR", "device": ["mobile"], "lang": "tr" }, "url": "https://shop.example/tr/app", "weight": 100 }
```

| Criterion | Source | Values |
|---|---|---|
| `country` | `X-Geo-Country` header set by the gateway (`geo: true` on the route) | ISO 3166-1 alpha-2, one or a list |
| `device` | `User-Agent` class | `desktop`, `mobile`, `bot`, `other` |
| `lang` | First language of `Accept-Language` (by q-value) | primary subtag: `tr`, `en`, `de`… |

Every listed criterion must fit; a target without `match` fits everyone. Up to 20 targets.

## Scenario: country and device routing

```bash
slcurl -X POST $SL/v1/links -d '{
  "url": "https://shop.example/",
  "slug": "app",
  "targets": [
    { "match": { "country": ["TR", "AZ"] }, "url": "https://shop.example/tr/" },
    { "match": { "device": "mobile" }, "url": "https://apps.example/shop" }
  ]
}'
```

```bash
curl -sI $SL/app -H 'X-Geo-Country: TR' -A 'Mozilla/5.0 (Macintosh) Chrome/130'
# location: https://shop.example/tr/
curl -sI $SL/app -A 'Mozilla/5.0 (iPhone) Mobile Safari'
# location: https://apps.example/shop
curl -sI $SL/app -A 'Mozilla/5.0 (Macintosh) Chrome/130'
# location: https://shop.example/   (nothing matched: the link url)
```

## Scenario: A/B test of a landing page

```bash
slcurl -X POST $SL/v1/links -d '{
  "url": "https://shop.example/landing-a",
  "slug": "launch",
  "targets": [ { "url": "https://shop.example/landing-b", "weight": 50 } ]
}'
```

Half of the visitors go to `landing-b`, the rest to the link URL. The first visit sets

```
set-cookie: sl_ab=3f9c…; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax; Secure
```

and the same browser keeps its variant on every later visit (`AB_COOKIE_DAYS`, default 30). The key is mixed with the link code, so one visitor's variants of two different links are independent.

Read the result per variant:

```bash
slcurl "$SL/v1/links/launch/stats?days=14" | jq .byTarget
# [ { "targetIndex": null, "clicks": 498 }, { "targetIndex": 0, "clicks": 512 } ]
```

## How weights add up

- Matching targets share the traffic by `weight` (1-100, default 100).
- Total below 100: the rest goes to the link `url` (one target with weight 30 = 30 % B, 70 % the link url).
- Total 100 or more: the matching targets split it in proportion, the link url gets nothing.
- Two overlapping rules without weights (100 + 100) split 50/50 for visitors that fit both. Make the matches disjoint when one rule should win.

## Pitfalls

- Without the gateway's geo header, `country` never matches; the header is ignored unless it is two letters.
- A link with targets is never cached by shared caches, even when `permanent` (a `301` with `private, max-age=0, no-cache`): each visitor may get a different answer.
- Bots are routed like everyone else but never get the cookie.
- Target URLs go through the same checks as the link URL (`INVALID_URL`, `HOST_BLOCKED`, Safe Browsing); a bad target fails the whole request with the target index in the message (`targets[1].url: ...`).
- `PATCH { "targets": null }` removes all targets.
