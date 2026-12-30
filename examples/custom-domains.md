# Custom domains

One instance can serve short links on several hosts. `PUBLIC_BASE_URL` is the primary one; every other host is listed in `PUBLIC_HOSTS`:

```
PUBLIC_BASE_URL=https://s.example.com
PUBLIC_HOSTS=go.brand.example,l.partner.example
```

Point each host's DNS at the reverse proxy in front of this service and pass the original `Host` header (nginx: `proxy_set_header Host $host;`), or `X-Forwarded-Host` when `TRUSTED_PROXIES` lists that proxy. TLS certificates for these hosts live at the proxy.

## Scenario: a branded link

```bash
slcurl -X POST $SL/v1/links -d '{ "url": "https://brand.example/summer", "slug": "summer", "domain": "go.brand.example" }'
```

```json
{ "link": { "code": "summer", "domain": "go.brand.example", "shortUrl": "https://go.brand.example/summer", "qrUrl": "https://go.brand.example/summer/qr", "...": "..." } }
```

```bash
curl -sI https://go.brand.example/summer   # 302 to https://brand.example/summer
curl -sI https://s.example.com/summer      # 404 LINK_NOT_FOUND
```

A link answers only on its own host, so the same code cannot be reached (or counted) through another domain. A link without `domain` answers on the primary host and on any host that is not in `PUBLIC_HOSTS` (an internal name behind the proxy, `localhost`).

## Which hosts can I use?

`GET /v1/info` (no key needed) lists them, the primary host first:

```bash
curl -s $SL/v1/info | jq .hosts
# [ "s.example.com", "go.brand.example", "l.partner.example" ]
```

The console offers these in the domain picker; the first one is stored as `domain: null`.

## Statistics and listing per domain

```bash
slcurl "$SL/v1/stats?days=30" | jq .byDomain
# [ { "domain": "go.brand.example", "links": 12, "clicks": 5400 }, { "domain": null, "links": 40, "clicks": 3100 } ]
slcurl "$SL/v1/links?domain=go.brand.example"
```

## Pitfalls

- `domain` must be the primary host or one of `PUBLIC_HOSTS` (`400 DOMAIN_NOT_ALLOWED`); the primary host is stored as "no domain" (`domain: null`).
- A destination on any of the service's own hosts is refused as a loop (`INVALID_URL`).
- Changing a link's `domain` moves it: the old short URL stops working at once. Each click keeps the host it was served on, so `byDomain` still counts past clicks for the old host and new ones for the new host; such a link appears under both.
- Removing a host from `PUBLIC_HOSTS` makes its links unreachable until the host is added back or the links are moved.
