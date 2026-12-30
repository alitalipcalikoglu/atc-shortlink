/**
 * Shared JSDoc typedefs for the shortlink service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {number} redirectRateLimitMax
 * @property {number} permanentCacheSec  Cache-Control max-age of a 301 redirect.
 * @property {string} publicBaseUrl        Origin the short links are served from, no trailing slash.
 * @property {number} codeLength
 * @property {string} hashSecret           Salt for visitor hashing.
 * @property {number} clickRawDays        Click rows older than this are rolled up into one row per link and day.
 * @property {number} clickFlushMs         Buffered click rows are written at least this often.
 * @property {number} clickRetentionDays
 * @property {string[]} blockedHosts       Lower-case; exact or parent-domain match.
 * @property {string|null} safeBrowsingApiKey  Google Safe Browsing key; null = no reputation check.
 * @property {number} safeBrowsingTimeoutMs
 * @property {number} maxUrlLength
 * @property {boolean} defaultPermanent
 * @property {boolean} safeBrowsingFailClosed  Refuse (503) instead of accepting when Safe Browsing cannot be asked.
 * @property {string[]} publicHosts     Extra hosts links may be served on (`PUBLIC_HOSTS`), lower-case.
 * @property {number} abCookieDays      Lifetime of the `sl_ab` cookie that keeps a visitor's A/B choice.
 * @property {number} interstitialSeconds  Interstitial page auto-forward delay; 0 = no auto-forward.
 * @property {number} passwordRateLimitMax  Password attempts per address and link per 15 minutes.
 * @property {boolean} allowInsecureUrls  `ALLOW_INSECURE_URLS`: http webhook URLs (local installs only).
 * @property {{ secret: string|null, allowedHosts: string[], flushMs: number, timeoutMs: number }} clickWebhook
 */

/** @typedef {import('./config.js').Config} Config */

/**
 * @typedef {object} LinkRow
 * @property {string} code
 * @property {string} url
 * @property {number} permanent      1 = 301, 0 = 302.
 * @property {number} enabled
 * @property {number|null} expires_at
 * @property {number|null} max_clicks
 * @property {number} clicks
 * @property {number|null} last_click_at
 * @property {string} tags           JSON array of strings.
 * @property {string|null} note
 * @property {string} created_by     API key id.
 * @property {number} created_at
 * @property {number} updated_at
 * @property {UtmMode} utm_mode
 * @property {string|null} utm_params   JSON object of utm_* values (fixed mode).
 * @property {string|null} targets      JSON array of {@link Target}.
 * @property {string|null} domain       Host the link is served on; null = the PUBLIC_BASE_URL host.
 * @property {string|null} password_hash  scrypt$N$r$p$salt$hash.
 * @property {number} interstitial      1 = preview page before the redirect.
 * @property {string|null} webhook_url
 */

/** @typedef {'passthrough'|'strip'|'fixed'} UtmMode */

/**
 * @typedef {object} Target
 * @property {{ country?: string[], device?: string[], lang?: string[] }} match  Every listed criterion must fit; empty = always.
 * @property {string} url
 * @property {number} [weight]
 */

/** @typedef {'active'|'disabled'|'expired'|'exhausted'} LinkStatus */

/** @typedef {'desktop'|'mobile'|'bot'|'other'} Device */

/**
 * @typedef {object} ClickRow
 * @property {number} id
 * @property {string} code
 * @property {number} at
 * @property {string} visitor        Salted hash of address + user agent.
 * @property {string|null} referrer  Host only.
 * @property {Device} device
 * @property {number|null} [target_index]  Index of the target that served the click; null = the link's own url.
 * @property {string|null} [country]       ISO country from the `X-Geo-Country` header, when present.
 * @property {string|null} [domain]        Host the click was served on (the link's domain at click time); null = the PUBLIC_BASE_URL host.
 */

/**
 * @typedef {object} LinkInput
 * @property {string} url
 * @property {string} [slug]
 * @property {boolean} [permanent]
 * @property {string|null} [expiresAt]   ISO 8601.
 * @property {number|null} [maxClicks]
 * @property {string[]} [tags]
 * @property {string|null} [note]
 * @property {UtmMode} [utm]
 * @property {Record<string, string>|null} [utmParams]
 * @property {TargetInput[]|null} [targets]
 * @property {string|null} [domain]
 * @property {string|null} [password]   Plain text in; only the hash is stored.
 * @property {boolean} [interstitial]
 * @property {string|null} [webhookUrl]
 * @property {boolean} [dedupe]          Return an existing identical link instead of creating one.
 */

/**
 * @typedef {object} TargetInput
 * @property {{ country?: string|string[], device?: string|string[], lang?: string|string[] }} [match]
 * @property {string} url
 * @property {number} [weight]
 */

/**
 * @typedef {object} LinkPatch
 * @property {string} [url]
 * @property {boolean} [permanent]
 * @property {boolean} [enabled]
 * @property {string|null} [expiresAt]
 * @property {number|null} [maxClicks]
 * @property {string[]} [tags]
 * @property {string|null} [note]
 * @property {UtmMode} [utm]
 * @property {Record<string, string>|null} [utmParams]
 * @property {TargetInput[]|null} [targets]
 * @property {string|null} [domain]
 * @property {string|null} [password]
 * @property {boolean} [interstitial]
 * @property {string|null} [webhookUrl]
 */

/**
 * @typedef {object} ListFilter
 * @property {string} [q]        Substring of code or URL.
 * @property {string} [tag]
 * @property {LinkStatus} [status]
 * @property {string} [createdBy]
 * @property {string|null} [domain]  null = links on the PUBLIC_BASE_URL host.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
