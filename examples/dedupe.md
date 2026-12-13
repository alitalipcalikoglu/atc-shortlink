# Dedupe

`dedupe: true` on `POST /v1/links` returns the existing link for the same destination instead of making a new code. Useful for "share" buttons and imports that may run twice.

```bash
slcurl -X POST $SL/v1/links -d '{ "url": "https://shop.example/item/42", "dedupe": true }'
```

First call:

```
HTTP/1.1 201 Created
{ "link": { "code": "aZ3k9Qx", "...": "..." }, "deduplicated": false }
```

Every later call with the same URL:

```
HTTP/1.1 200 OK
{ "link": { "code": "aZ3k9Qx", "...": "..." }, "deduplicated": true }
```

## What counts as the same

- The normalised URL (`https://Shop.example/item/42` and `https://shop.example/item/42` are the same; query and fragment are part of it).
- The same `domain` (a link on `go.brand.example` is not reused for the primary host).
- The existing link must still redirect: disabled, expired and exhausted links are never returned; a new link is made instead.
- The oldest matching link wins, whoever created it.

## Pitfalls

- On a match the rest of the request is ignored (slug, tags, targets, password…): the existing link is returned unchanged. Do not use `dedupe` when the options matter; create, then `PATCH`.
- Batch items take `dedupe` too; a matched item reports `"deduplicated": true` in its result.
- Without `dedupe` nothing changes: every call makes a new code.
