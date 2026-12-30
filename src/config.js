import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustedProxies } from '@atc-web/atc-service-core/config';
import { HostName } from './domain/host-name.js';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustedProxies = v.trustedProxies;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.rateLimitMax = v.rateLimitMax;
    this.redirectRateLimitMax = v.redirectRateLimitMax;
    this.permanentCacheSec = v.permanentCacheSec;
    this.publicBaseUrl = v.publicBaseUrl;
    this.codeLength = v.codeLength;
    this.hashSecret = v.hashSecret;
    this.clickRetentionDays = v.clickRetentionDays;
    this.clickRawDays = v.clickRawDays;
    this.clickFlushMs = v.clickFlushMs;
    this.blockedHosts = v.blockedHosts;
    this.safeBrowsingApiKey = v.safeBrowsingApiKey;
    this.safeBrowsingTimeoutMs = v.safeBrowsingTimeoutMs;
    this.maxUrlLength = v.maxUrlLength;
    this.defaultPermanent = v.defaultPermanent;
    this.safeBrowsingFailClosed = v.safeBrowsingFailClosed;
    this.publicHosts = v.publicHosts;
    this.abCookieDays = v.abCookieDays;
    this.interstitialSeconds = v.interstitialSeconds;
    this.passwordRateLimitMax = v.passwordRateLimitMax;
    this.allowInsecureUrls = v.allowInsecureUrls;
    this.clickWebhook = v.clickWebhook;
    if (this.clickRawDays > this.clickRetentionDays) throw new ConfigError('CLICK_RAW_DAYS must not exceed CLICK_RETENTION_DAYS');
    Object.freeze(this);
  }

  /** Bound on the database part of the in-flight requests `app.close()` waits for (redirects, list and write calls). */
  static REQUEST_DRAIN_MS = 5_000;
  /** Room for the close calls (server, click buffer, database) after the drains. */
  static SHUTDOWN_MARGIN_MS = 5_000;

  /**
   * Force-exit budget of a graceful shutdown: the request drain plus the one outbound call a request
   * may wait on (the Safe Browsing lookup of a create, `SAFE_BROWSING_TIMEOUT_MS`, counted whether or
   * not the check is enabled so the budget does not shrink when it is turned on), one click flush
   * (`CLICK_FLUSH_MS`), the final click-webhook delivery (`CLICK_WEBHOOK_TIMEOUT_MS`, counted whether or
   * not webhooks are enabled, like the Safe Browsing timeout), the audit drain budget and a margin for
   * the close calls. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it.
   */
  get forceExitMs() { return Config.REQUEST_DRAIN_MS + this.safeBrowsingTimeoutMs + this.clickFlushMs + this.clickWebhook.timeoutMs + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS; }

  /** Every host a link may be served on: the `PUBLIC_BASE_URL` host first, then `PUBLIC_HOSTS`. */
  get allHosts() {
    return [this.publicHost, ...this.publicHosts.filter((h) => h !== this.publicHost)];
  }

  /** Host part of the public base URL, lower-case. */
  get publicHost() {
    return HostName.canonical(new URL(this.publicBaseUrl).hostname);
  }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);

    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    // https only; http needs ALLOW_INSECURE_URLS=true (a local install), see EnvReader#url.
    const publicBaseUrl = Config.#origin(r.url('PUBLIC_BASE_URL', { required: true }), 'PUBLIC_BASE_URL');
    const hashSecret = r.required('HASH_SECRET');
    if (hashSecret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`HASH_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);

    return new Config({
      port: r.port('PORT', 3006),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustedProxies: parseTrustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      bodyLimit: r.integer('BODY_LIMIT', 16_384, { min: 1_024 }),
      dbPath: r.optional('DB_PATH') || './data/shortlink.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys: Config.#parseApiKeys(r.required('SHORTLINK_API_KEYS')),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      redirectRateLimitMax: r.integer('REDIRECT_RATE_LIMIT_MAX', 300, { min: 1 }),
      // A 301 is cached by browsers and CDNs for this long: disabling or expiring the link only takes effect after it.
      permanentCacheSec: r.integer('PERMANENT_CACHE_SEC', 300, { min: 0, max: 31_536_000 }),
      publicBaseUrl,
      codeLength: r.integer('CODE_LENGTH', 7, { min: 4, max: 16 }),
      hashSecret,
      clickRetentionDays: r.integer('CLICK_RETENTION_DAYS', 365, { min: 1 }),
      clickRawDays: r.integer('CLICK_RAW_DAYS', 30, { min: 1 }),
      clickFlushMs: r.integer('CLICK_FLUSH_MS', 1_000, { min: 50, max: 60_000 }),
      blockedHosts: Config.#blockedHosts(r.list('BLOCKED_HOSTS')),
      maxUrlLength: r.integer('MAX_URL_LENGTH', 2_048, { min: 64, max: 8_192 }),
      defaultPermanent: r.boolean('DEFAULT_PERMANENT', false),
      safeBrowsingApiKey: r.optional('SAFE_BROWSING_API_KEY') || null,
      safeBrowsingTimeoutMs: r.integer('SAFE_BROWSING_TIMEOUT_MS', 3_000, { min: 200, max: 30_000 }),
      safeBrowsingFailClosed: r.boolean('SAFE_BROWSING_FAIL_CLOSED', false),
      publicHosts: Config.#hosts(r.optional('PUBLIC_HOSTS'), 'PUBLIC_HOSTS'),
      abCookieDays: r.integer('AB_COOKIE_DAYS', 30, { min: 1, max: 365 }),
      interstitialSeconds: r.integer('INTERSTITIAL_SECONDS', 5, { min: 0, max: 60 }),
      passwordRateLimitMax: r.integer('PASSWORD_RATE_LIMIT_MAX', 10, { min: 1, max: 1_000 }),
      allowInsecureUrls: r.boolean('ALLOW_INSECURE_URLS', false),
      clickWebhook: Config.#clickWebhook(r),
    });
  }

  /**
   * Click webhooks are on when `CLICK_WEBHOOK_SECRET` is set; then `CLICK_WEBHOOK_ALLOWED_HOSTS` (the
   * SSRF allowlist) is required too.
   * @param {EnvReader} r
   * @returns {{ secret: string|null, allowedHosts: string[], flushMs: number, timeoutMs: number }}
   */
  static #clickWebhook(r) {
    const secret = r.optional('CLICK_WEBHOOK_SECRET') || null;
    const allowedHosts = Config.#hosts(r.optional('CLICK_WEBHOOK_ALLOWED_HOSTS'), 'CLICK_WEBHOOK_ALLOWED_HOSTS');
    if (secret !== null && secret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`CLICK_WEBHOOK_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    if (secret !== null && allowedHosts.length === 0) throw new ConfigError('CLICK_WEBHOOK_SECRET needs CLICK_WEBHOOK_ALLOWED_HOSTS (the hosts webhook URLs may point at)');
    return {
      secret,
      allowedHosts,
      flushMs: r.integer('CLICK_WEBHOOK_FLUSH_MS', 5_000, { min: 200, max: 300_000 }),
      timeoutMs: r.integer('CLICK_WEBHOOK_TIMEOUT_MS', 5_000, { min: 500, max: 30_000 }),
    };
  }

  /**
   * Block list entries in the spelling destinations are compared in; one that is no host name would
   * silently block nothing, so it stops the start.
   * @param {string[]} entries
   */
  static #blockedHosts(entries) {
    return [...new Set(entries.map((entry) => {
      const host = HostName.parse(entry);
      if (host === null) throw new ConfigError(`BLOCKED_HOSTS entry "${entry}" is not a host name (no scheme, port, path or wildcard; subdomains are included)`);
      return host;
    }))];
  }

  /**
   * Comma-separated host names, lower-cased; each a plain DNS name (no scheme, port or path).
   * @param {string} raw @param {string} name
   */
  static #hosts(raw, name) {
    const hosts = raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    for (const h of hosts) if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(h)) throw new ConfigError(`${name} entry "${h}" is not a host name`);
    return [...new Set(hosts)];
  }

  /**
   * @param {string} value
   * @param {string} name
   */
  static #origin(value, name) {
    let u;
    try {
      u = new URL(value);
    } catch {
      throw new ConfigError(`${name} must be an absolute URL`);
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
      throw new ConfigError(`${name} must be a bare origin like https://s.example.com`);
    }
    return u.origin;
  }

  /**
   * Parse `id:secret[:role],…`. Role defaults to `readwrite`.
   * @param {string} raw
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw) {
    return parseApiKeys(raw, 'SHORTLINK_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role }) => ({ id, secret, role: /** @type {KeyRole} */ (role) }));
  }
}
