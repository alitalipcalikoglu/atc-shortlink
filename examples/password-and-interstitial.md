# Password and interstitial pages

## Password-protected links

```bash
slcurl -X POST $SL/v1/links -d '{ "url": "https://files.example/q3-report.pdf", "slug": "q3", "password": "board-2026" }'
```

The response says `"passwordProtected": true`; neither the password nor its hash is ever returned (it is stored as an scrypt hash, and audit events record a changed password as `"[set]"`).

A visitor opening `$SL/q3` gets a small HTML form instead of a redirect:

```
HTTP/1.1 200 OK
content-type: text/html; charset=utf-8
content-security-policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'
cache-control: no-store
```

The page has no script; the form posts back to the same URL. A proxy in front must not add `form-action 'self'`: Chrome applies it to the redirect as well and would not open the destination.

```bash
curl -si -X POST $SL/q3 -d 'password=board-2026'
```

```
HTTP/1.1 303 See Other
location: https://files.example/q3-report.pdf
cache-control: no-store
```

A wrong password answers `401` with the form and "Wrong password.". The click is counted only after a correct password; showing the form counts nothing. The preview `$SL/q3+` shows the form too, never the destination; that form posts to `$SL/q3`, so the right password opens the destination.

Attempts are limited per client address **and** link: `PASSWORD_RATE_LIMIT_MAX` (default 10) per 15 minutes, successful ones included, then `429 RATE_LIMITED` with `Retry-After`. The general limit of the public routes (`REDIRECT_RATE_LIMIT_MAX` per address and minute) applies too, also to codes that do not exist.

Remove the password with `PATCH { "password": null }`.

## Interstitial page

```bash
slcurl -X POST $SL/v1/links -d '{ "url": "https://partner.example/offer", "slug": "offer", "interstitial": true }'
```

The visit is counted and the visitor sees the destination with a **Continue** link; after `INTERSTITIAL_SECONDS` (default 5) the browser forwards on its own (`<meta http-equiv="refresh">`, no script). `INTERSTITIAL_SECONDS=0` disables the automatic forward.

With both options the password comes first, then the interstitial page.

## Pitfalls

- `HEAD` on a protected or interstitial link answers `200` without a body and counts nothing.
- The form uses a plain urlencoded POST with only `password` (4 KiB limit); other fields are refused (`400`).
- Passwords are 4-200 characters (`400 INVALID_PASSWORD` or `VALIDATION_FAILED`). One shared password per link: it is a speed bump, not per-user access control.
- A protected link is never cached: every answer is `no-store`.
