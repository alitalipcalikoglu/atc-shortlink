# UTM handling

Every link has a `utm` mode that decides which `utm_*` parameters reach the destination.

| Mode | Destination gets |
|---|---|
| `passthrough` (default) | The stored URL, plus every `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id` of the visit (the visit's value wins over the stored one). Other query parameters of the visit are ignored. |
| `strip` | The stored URL without any `utm_*` parameter; the visit's are ignored. |
| `fixed` | The stored URL with its `utm_*` replaced by `utmParams`; the visit's are ignored. |

## Scenario: one poster, one link, campaign values you control

```bash
slcurl -X POST $SL/v1/links -d '{
  "url": "https://shop.example/spring?utm_source=old",
  "slug": "poster",
  "utm": "fixed",
  "utmParams": { "utm_source": "poster", "utm_medium": "print", "utm_campaign": "spring" }
}'
```

```json
{ "link": { "code": "poster", "utm": "fixed", "utmParams": { "utm_source": "poster", "utm_medium": "print", "utm_campaign": "spring" }, "...": "..." } }
```

```bash
curl -sI "$SL/poster?utm_source=someone-else"
```

```
HTTP/1.1 302 Found
location: https://shop.example/spring?utm_source=poster&utm_medium=print&utm_campaign=spring
```

## Scenario: one link shared in several channels

Keep the default `passthrough` and append the campaign per channel:

```bash
curl -sI "$SL/spring?utm_source=newsletter&utm_medium=email"
# location: https://shop.example/spring?utm_source=newsletter&utm_medium=email
```

## Pitfalls

- `utmParams` is accepted only with `utm: "fixed"` and only the six keys above (`400 INVALID_UTM` otherwise). Values are 1-200 characters.
- `PATCH { "utm": "passthrough" }` on a fixed link drops its `utmParams`; send them again if you switch back.
- The mode applies to targets too: a target URL gets the same treatment as the main URL.
- `passthrough` is the default for links created before this option existed as well: a visit with `?utm_source=x` now carries it to the destination.
