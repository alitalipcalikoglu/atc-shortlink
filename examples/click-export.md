# Click export

`GET /v1/links/:code/clicks/export` streams the raw click log of one link, oldest first. Read role.

```bash
slcurl -o spring.csv "$SL/v1/links/spring/clicks/export?format=csv&from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00Z"
```

```
HTTP/1.1 200 OK
content-type: text/csv; charset=utf-8
content-disposition: attachment; filename="spring-clicks.csv"
cache-control: no-store
x-content-type-options: nosniff
```

```csv
at,visitor,referrer,device,country,target_index
2026-12-01T08:12:44.120Z,9f2c4e…,instagram.com,mobile,TR,
2026-12-01T08:13:02.871Z,1a77b0…,,desktop,,0
```

NDJSON, one object per line, the same fields as `recent` in the stats:

```bash
slcurl "$SL/v1/links/spring/clicks/export?format=ndjson" | head -1
# {"at":"2026-12-01T08:12:44.120Z","visitor":"9f2c4e…","referrer":"instagram.com","device":"mobile","country":"TR","targetIndex":null}
```

| Parameter | Meaning |
|---|---|
| `format` | `csv` (default) or `ndjson` |
| `from` | ISO 8601, inclusive; default: the beginning |
| `to` | ISO 8601, exclusive; default: now |

## Pitfalls

- Only raw rows are exported. Clicks older than `CLICK_RAW_DAYS` are rolled up into daily totals (see [click-recording.md](click-recording.md)) and have no per-click detail; export regularly if you need every click.
- Bots are included (`device` = `bot`); filter them if you count humans.
- `INVALID_RANGE` (400) for an unparsable timestamp or `from` not before `to`.
- The response is streamed page by page from the database, so large exports do not load into memory; the client controls the pace.
- CSV cells starting with `=`, `+`, `-` or `@` get a leading `'` so spreadsheets never run them as formulas.
