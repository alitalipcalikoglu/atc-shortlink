import { HostName } from './host-name.js';
import { LinkError } from './errors.js';
import { LinkRouter } from './link-router.js';
import { PasswordHasher } from './password-hasher.js';
import { Slug } from './slug.js';
import { Visitor } from './visitor.js';

/** @typedef {import('../store/link-store.js').LinkStore} LinkStore */
/** @typedef {import('../store/click-store.js').ClickStore} ClickStore */
/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').LinkRow} LinkRow */
/** @typedef {import('../types.js').LinkInput} LinkInput */
/** @typedef {import('../types.js').LinkPatch} LinkPatch */
/** @typedef {import('../types.js').LinkStatus} LinkStatus */
/** @typedef {import('../types.js').ListFilter} ListFilter */

/**
 * @typedef {object} ServiceOptions
 * @property {number} codeLength
 * @property {string} publicHost
 * @property {string[]} blockedHosts
 * @property {number} maxUrlLength
 * @property {boolean} defaultPermanent
 * @property {string[]} [publicHosts]  Every host links may be served on, the PUBLIC_BASE_URL host first. Default: [publicHost].
 */

/**
 * @typedef {object} Extras  Values computed asynchronously before the synchronous write.
 * @property {string|null} [passwordHash]  Required when the input carries `password`.
 */

/**
 * @typedef {object} Hit
 * @property {string} ip
 * @property {string} userAgent
 * @property {string} [referer]
 * @property {string|null} [country]   From `X-Geo-Country`.
 * @property {string|null} [lang]      Primary language subtag of `Accept-Language`.
 * @property {string} [abKey]          The visitor's `sl_ab` cookie value.
 * @property {URLSearchParams} [query] Query string of the short link request.
 * @property {string|null} [domain]    Host the request came in on; null = the PUBLIC_BASE_URL host.
 */

/**
 * @typedef {object} Resolution
 * @property {string} url
 * @property {boolean} permanent
 * @property {number|null} targetIndex
 * @property {boolean} split        A weighted A/B draw decided it.
 * @property {boolean} interstitial
 */

/** Use-cases: create, update, delete, list, resolve for redirect, record clicks, statistics. */
export class LinkService {
  static CODE_ATTEMPTS = 5;
  static BATCH_MAX = 500;

  /**
   * @param {object} deps
   * @param {Database} deps.db
   * @param {LinkStore} deps.links
   * @param {ClickStore} deps.clicks
   * @param {Visitor} deps.visitor
   * @param {ServiceOptions} deps.options
   * @param {import('./url-reputation.js').UrlReputation|null} [deps.reputation]  Safe Browsing check; null = off.
   * @param {import('./click-webhooks.js').ClickWebhooks|null} [deps.webhooks]  Click webhook queue; null = off.
   */
  constructor({ db, links, clicks, visitor, options, reputation = null, webhooks = null }) {
    this.reputation = reputation;
    this.webhooks = webhooks;
    this.hosts = options.publicHosts?.length ? options.publicHosts : [options.publicHost];
    this.db = db;
    this.links = links;
    this.clicks = clicks;
    this.visitor = visitor;
    this.options = options;
  }

  /**
   * @param {LinkInput} input
   * @param {string} createdBy  API key id.
   * @param {number} [now]
   * @param {Extras} [extras]
   * @returns {LinkRow}
   */
  create(input, createdBy, now = Date.now(), extras = {}) {
    return this.createOrReuse(input, createdBy, now, extras).row;
  }

  /**
   * Create a link; with `dedupe: true` an active link for the same normalised url on the same
   * domain is returned instead (the rest of the input is then ignored).
   * @param {LinkInput} input
   * @param {string} createdBy
   * @param {number} [now]
   * @param {Extras} [extras]
   * @returns {{ row: LinkRow, deduplicated: boolean }}
   */
  createOrReuse(input, createdBy, now = Date.now(), extras = {}) {
    const url = this.#url(input.url);
    const domain = this.#domain(input.domain);
    if (input.dedupe) {
      const existing = this.links.findDuplicate(url, domain, now);
      if (existing) return { row: existing, deduplicated: true };
    }
    const expiresAt = LinkService.#expiry(input.expiresAt, now);
    const utm = LinkRouter.utm(input.utm, input.utmParams);
    const base = {
      url, permanent: (input.permanent ?? this.options.defaultPermanent) ? 1 : 0, enabled: 1, expires_at: expiresAt,
      max_clicks: input.maxClicks ?? null, tags: LinkService.#tags(input.tags), note: input.note ?? null, created_by: createdBy, created_at: now, updated_at: now,
      utm_mode: utm.mode, utm_params: utm.params, targets: LinkRouter.targets(input.targets, (u) => this.#url(u)), domain,
      password_hash: LinkService.#passwordHash(input.password, extras), interstitial: input.interstitial ? 1 : 0, webhook_url: this.#webhook(input.webhookUrl),
    };
    if (input.slug !== undefined) {
      if (!Slug.isValid(input.slug)) throw new LinkError('SLUG_RESERVED', 'slug must be 3-64 characters: letters, digits, _ and -, starting with a letter or digit');
      if (Slug.isReserved(input.slug)) throw new LinkError('SLUG_RESERVED', `"${input.slug}" is reserved`);
      if (this.links.byCode(input.slug)) throw new LinkError('SLUG_TAKEN', `"${input.slug}" is already in use`);
      return { row: this.links.insert({ code: input.slug, ...base }), deduplicated: false };
    }
    for (let attempt = 0; attempt < LinkService.CODE_ATTEMPTS; attempt++) {
      const code = Slug.random(this.options.codeLength);
      if (Slug.isReserved(code) || this.links.byCode(code)) continue;
      return { row: this.links.insert({ code, ...base }), deduplicated: false };
    }
    throw new Error(`could not find a free ${this.options.codeLength}-character code after ${LinkService.CODE_ATTEMPTS} attempts; raise CODE_LENGTH`);
  }

  /**
   * The asynchronous part of a write: the scrypt hash of a new password.
   * @param {{ password?: string|null }} input
   * @returns {Promise<Extras>}
   */
  static async prepare(input) {
    if (input.password === undefined || input.password === null) return {};
    if (input.password.length < PasswordHasher.MIN_LENGTH || input.password.length > PasswordHasher.MAX_LENGTH) {
      throw new LinkError('INVALID_PASSWORD', `password must be ${PasswordHasher.MIN_LENGTH}-${PasswordHasher.MAX_LENGTH} characters`);
    }
    return { passwordHash: await PasswordHasher.hash(input.password) };
  }

  /**
   * Refuse URLs that Safe Browsing lists (no-op without SAFE_BROWSING_API_KEY). When the API
   * cannot be asked, the URLs are accepted unless SAFE_BROWSING_FAIL_CLOSED is on (then 503
   * URL_CHECK_UNAVAILABLE).
   * @param {string|string[]} urls  The link url plus its target urls.
   */
  async assertSafe(urls) {
    const list = Array.isArray(urls) ? urls : [urls];
    const flagged = this.reputation ? await this.reputation.check(list) : new Map();
    for (const url of list) {
      const threat = flagged.get(url);
      if (threat) throw new LinkError('URL_UNSAFE', `url is listed by Safe Browsing (${threat})`, { threat });
    }
  }

  /**
   * Every url of an input that Safe Browsing should see.
   * @param {{ url?: string, targets?: { url: string }[]|null }} input
   */
  static urlsOf(input) {
    return [...(input.url !== undefined ? [input.url] : []), ...(input.targets ?? []).map((t) => t.url)];
  }

  /**
   * Create many links in one call; every item succeeds or fails on its own.
   * @param {LinkInput[]} inputs  At most BATCH_MAX.
   * @param {string} createdBy
   * @param {number} [now]
   * @returns {Promise<({ index: number, link: LinkRow, deduplicated: boolean } | { index: number, error: { code: string, message: string } })[]>}
   */
  async createBatch(inputs, createdBy, now = Date.now()) {
    const flagged = this.reputation ? await this.reputation.check(inputs.flatMap((i) => LinkService.urlsOf(i))) : new Map();
    const extras = await Promise.all(inputs.map((input) => LinkService.prepare(input).catch((err) => err)));
    return inputs.map((input, index) => {
      try {
        if (extras[index] instanceof Error) throw extras[index];
        const threat = LinkService.urlsOf(input).map((u) => flagged.get(u)).find(Boolean);
        if (threat) throw new LinkError('URL_UNSAFE', `url is listed by Safe Browsing (${threat})`, { threat });
        const { row, deduplicated } = this.createOrReuse(input, createdBy, now, extras[index]);
        return { index, link: row, deduplicated };
      } catch (err) {
        if (err instanceof LinkError) return { index, error: { code: err.code, message: err.message } };
        throw err;
      }
    });
  }

  /** @param {string} code */
  get(code) {
    const row = this.links.byCode(code);
    if (!row) throw new LinkError('LINK_NOT_FOUND', 'link not found');
    return row;
  }

  /**
   * @param {string} code
   * @param {LinkPatch} patch
   * @param {number} [now]
   * @param {Extras} [extras]
   */
  update(code, patch, now = Date.now(), extras = {}) {
    const row = this.get(code);
    const next = { ...row, updated_at: now };
    if (patch.utm !== undefined || patch.utmParams !== undefined) {
      // Changing the mode away from "fixed" drops the fixed values unless new ones are sent.
      const mode = patch.utm ?? row.utm_mode;
      const params = patch.utmParams !== undefined ? patch.utmParams : (mode === 'fixed' ? /** @type {Record<string, string>|null} */ (row.utm_params ? JSON.parse(row.utm_params) : null) : null);
      const utm = LinkRouter.utm(mode, params);
      next.utm_mode = utm.mode;
      next.utm_params = utm.params;
    }
    if (patch.targets !== undefined) next.targets = LinkRouter.targets(patch.targets, (u) => this.#url(u));
    if (patch.domain !== undefined) next.domain = this.#domain(patch.domain);
    if (patch.password !== undefined) next.password_hash = LinkService.#passwordHash(patch.password, extras);
    if (patch.interstitial !== undefined) next.interstitial = patch.interstitial ? 1 : 0;
    if (patch.webhookUrl !== undefined) next.webhook_url = this.#webhook(patch.webhookUrl);
    if (patch.url !== undefined) next.url = this.#url(patch.url);
    if (patch.permanent !== undefined) next.permanent = patch.permanent ? 1 : 0;
    if (patch.enabled !== undefined) next.enabled = patch.enabled ? 1 : 0;
    if (patch.expiresAt !== undefined) next.expires_at = LinkService.#expiry(patch.expiresAt, now);
    if (patch.maxClicks !== undefined) next.max_clicks = patch.maxClicks;
    if (patch.tags !== undefined) next.tags = LinkService.#tags(patch.tags);
    if (patch.note !== undefined) next.note = patch.note;
    return this.links.update(next);
  }

  /** @param {string} code */
  remove(code) {
    if (!this.links.remove(code)) throw new LinkError('LINK_NOT_FOUND', 'link not found');
  }

  /**
   * @param {ListFilter} filter
   * @param {{ limit: number, cursor?: string, now?: number }} page
   */
  list(filter, { limit, cursor, now = Date.now() }) {
    const before = cursor ? Cursor.decode(cursor) : undefined;
    const rows = this.links.list(filter, { limit: limit + 1, before, now });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? Cursor.encode(last) : null };
  }

  /**
   * @param {LinkRow} row
   * @param {number} [now]
   * @returns {LinkStatus}
   */
  static status(row, now = Date.now()) {
    if (!row.enabled) return 'disabled';
    if (row.expires_at !== null && row.expires_at <= now) return 'expired';
    if (row.max_clicks !== null && row.clicks >= row.max_clicks) return 'exhausted';
    return 'active';
  }

  /**
   * Resolve a code for redirection and record the click. Bots are counted in the click log
   * with `device = bot` but do not consume `maxClicks`.
   *
   * Correctness: for a link with `maxClicks = N`, any number of concurrent callers (same process
   * or different processes/connections sharing the database) can never produce more than N
   * successful (non-bot) resolves between them. `links.hitIfActive()` is a single atomic
   * conditional `UPDATE` — the "still under the limit" check and the increment happen in one
   * statement, so there is no read-then-write gap for two callers to both observe "not yet
   * exhausted" and both succeed. This holds across connections/processes, not just within one:
   * SQLite itself (WAL + a busy-timeout, see `db.js`) serializes the writes, not a process-local
   * mutex — the same guarantee would hold even with no in-process concurrency at all.
   *
   * A link served on another domain than the one the request came in on is unknown here
   * (`LINK_NOT_FOUND`), so a code cannot be reached through a host it was not made for.
   * @param {string} code
   * @param {Hit} hit
   * @param {number} [now]
   * @returns {Resolution}
   */
  follow(code, hit, now = Date.now()) {
    const device = Visitor.device(hit.userAgent);
    const domain = hit.domain ?? null;
    if (device === 'bot') {
      // Bots never consume maxClicks, so there is nothing to make atomic for them — a plain read
      // is exactly as safe here as it always was.
      const row = this.#onDomain(this.links.byCode(code), domain);
      const status = LinkService.status(row, now);
      if (status !== 'active') throw new LinkError('LINK_GONE', `link is ${status}`, { status });
      return this.#record(row, hit, device, now);
    }

    // A link on another domain must not consume a click: check before the counted write.
    const before = this.#onDomain(this.links.byCode(code), domain);
    // The counter is the exact number and enforces maxClicks: one atomic write. The click row is detail, buffered.
    const claimed = this.links.hitIfActive(before.code, now);
    if (!claimed) throw LinkService.#followFailure(this.links.byCode(code), now);
    const row = this.links.byCode(code);
    // Deleted between the counted hit and this read (another request): a 404, not a crash.
    if (!row) throw new LinkError('LINK_NOT_FOUND', 'link not found');
    return this.#record(row, hit, device, now);
  }

  /**
   * Where a visit would go, without counting it (`HEAD /:code`, the password form, previews).
   * @param {string} code
   * @param {Hit} hit
   * @param {number} [now]
   * @returns {{ row: LinkRow, resolution: Resolution }}
   */
  peek(code, hit, now = Date.now()) {
    const row = this.#onDomain(this.links.byCode(code), hit.domain ?? null);
    const status = LinkService.status(row, now);
    if (status !== 'active') throw new LinkError('LINK_GONE', `link is ${status}`, { status });
    return { row, resolution: this.#resolve(row, hit, Visitor.device(hit.userAgent)) };
  }

  /**
   * Check a link's password (constant time; false for a link without one).
   * @param {LinkRow} row
   * @param {string} password
   */
  static async checkPassword(row, password) {
    return row.password_hash !== null && await PasswordHasher.verify(password, row.password_hash);
  }

  /**
   * @param {LinkRow} row @param {Hit} hit @param {import('../types.js').Device} device @param {number} now
   * @returns {Resolution}
   */
  #record(row, hit, device, now) {
    const resolution = this.#resolve(row, hit, device);
    const visitor = this.visitor.hash(hit.ip, hit.userAgent);
    const referrer = Visitor.referrerHost(hit.referer, hit.domain ?? this.options.publicHost);
    const country = hit.country ?? null;
    this.clicks.record({ code: row.code, at: now, visitor, referrer, device, target_index: resolution.targetIndex, country, domain: row.domain });
    if (row.webhook_url && this.webhooks) {
      this.webhooks.enqueue(row.webhook_url, { code: row.code, at: new Date(now).toISOString(), domain: row.domain, device, referrer, country, targetIndex: resolution.targetIndex, visitor });
    }
    return resolution;
  }

  /** @param {LinkRow} row @param {Hit} hit @param {import('../types.js').Device} device @returns {Resolution} */
  #resolve(row, hit, device) {
    const { url, targetIndex, split } = LinkRouter.choose(row, { country: hit.country ?? null, device, lang: hit.lang ?? null, abKey: hit.abKey ?? '', query: hit.query });
    return { url, permanent: row.permanent === 1, targetIndex, split, interstitial: row.interstitial === 1 };
  }

  /**
   * @param {LinkRow|undefined} row
   * @param {string|null} domain
   * @returns {LinkRow}
   */
  #onDomain(row, domain) {
    if (!row || (row.domain ?? null) !== domain) throw new LinkError('LINK_NOT_FOUND', 'link not found');
    return row;
  }

  /**
   * Classifies why `hitIfActive` returned false — not found, disabled, expired, or exhausted.
   * This read cannot itself grant an extra click (the atomic attempt already happened and
   * failed), so it is purely explanatory, never part of the correctness primitive itself. In the
   * vanishingly narrow window where a concurrent admin change (e.g. raising `maxClicks`) makes the
   * row look `active` again by the time of this read, the failure is still reported as
   * `exhausted` — `hitIfActive` is the one true answer for whether a click was granted; this is
   * only ever about the wording of the error.
   * @param {LinkRow|undefined} row
   * @param {number} now
   */
  static #followFailure(row, now) {
    if (!row) return new LinkError('LINK_NOT_FOUND', 'link not found');
    const status = LinkService.status(row, now);
    const reported = status === 'active' ? 'exhausted' : status;
    return new LinkError('LINK_GONE', `link is ${reported}`, { status: reported });
  }

  /**
   * @param {string} code
   * @param {number} days
   * @param {number} [now]
   */
  stats(code, days, now = Date.now()) {
    const row = this.get(code);
    const since = now - days * 86_400_000;
    return { code, days, since, total: row.clicks, ...this.clicks.stats(code, since), recent: this.clicks.recent(code, 20) };
  }

  /**
   * @param {number} days
   * @param {number} [now]
   */
  overview(days, now = Date.now()) {
    const since = now - days * 86_400_000;
    return { days, since, links: this.links.counts(now), clicksInWindow: this.clicks.countSince(since), topLinks: this.links.top(since, 10), byDomain: this.links.byDomain(since) };
  }

  /**
   * Raw clicks of one link for an export; `from`/`to` ISO 8601, both optional, `to` exclusive.
   * @param {string} code
   * @param {{ from?: string, to?: string }} range
   * @param {number} [now]
   */
  exportClicks(code, range, now = Date.now()) {
    const row = this.get(code);
    const parse = (/** @type {string|undefined} */ v, /** @type {number} */ fallback, /** @type {string} */ name) => {
      if (v === undefined) return fallback;
      const t = Date.parse(v);
      if (Number.isNaN(t)) throw new LinkError('INVALID_RANGE', `${name} is not a valid ISO 8601 timestamp`);
      return t;
    };
    const from = parse(range.from, 0, 'from');
    const to = parse(range.to, now + 1, 'to');
    if (from >= to) throw new LinkError('INVALID_RANGE', 'from must be before to');
    return { row, pages: this.clicks.exportPages(code, from, to) };
  }

  /**
   * The host part of a link's short URL; null = the PUBLIC_BASE_URL host.
   * @param {string|null|undefined} raw
   * @returns {string|null}
   */
  #domain(raw) {
    if (raw === undefined || raw === null) return null;
    const host = raw.trim().toLowerCase();
    if (!this.hosts.includes(host)) throw new LinkError('DOMAIN_NOT_ALLOWED', `domain "${raw}" is not in PUBLIC_HOSTS`);
    return host === this.options.publicHost ? null : host;
  }

  /** @param {string|null|undefined} raw @returns {string|null} */
  #webhook(raw) {
    if (raw === undefined || raw === null) return null;
    if (!this.webhooks) throw new LinkError('WEBHOOKS_DISABLED', 'click webhooks are disabled (CLICK_WEBHOOK_SECRET is not set)');
    return this.webhooks.validate(raw);
  }

  /**
   * @param {string|null|undefined} password
   * @param {Extras} extras
   * @returns {string|null}
   */
  static #passwordHash(password, extras) {
    if (password === undefined || password === null) return null;
    if (typeof extras.passwordHash !== 'string') throw new Error('password given without its hash: call LinkService.prepare() first');
    return extras.passwordHash;
  }

  /** @param {string} raw */
  #url(raw) {
    if (raw.length > this.options.maxUrlLength) throw new LinkError('INVALID_URL', `url is longer than ${this.options.maxUrlLength} characters`);
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new LinkError('INVALID_URL', 'url must be absolute');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new LinkError('INVALID_URL', 'url must use http or https');
    if (u.username || u.password) throw new LinkError('INVALID_URL', 'url must not contain credentials');
    const host = HostName.canonical(u.hostname);
    if (host === '') throw new LinkError('INVALID_URL', 'url has no host');
    if (host !== u.hostname) u.hostname = host; // stored in one spelling too, so dedupe finds it
    if (host === this.options.publicHost || this.hosts.includes(host)) throw new LinkError('INVALID_URL', 'url must not point at this service');
    if (this.options.blockedHosts.some((b) => host === b || host.endsWith(`.${b}`))) throw new LinkError('HOST_BLOCKED', `host "${host}" is not allowed`);
    return u.href;
  }

  /**
   * @param {string|null|undefined} iso
   * @param {number} now
   */
  static #expiry(iso, now) {
    if (iso === undefined || iso === null) return null;
    const t = Date.parse(iso);
    if (Number.isNaN(t)) throw new LinkError('INVALID_EXPIRY', 'expiresAt is not a valid ISO 8601 timestamp');
    if (t <= now) throw new LinkError('INVALID_EXPIRY', 'expiresAt must be in the future');
    return t;
  }

  /** @param {string[]|undefined} tags */
  static #tags(tags) {
    return JSON.stringify([...new Set((tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].sort());
  }
}

/** Opaque keyset cursor: `created_at:code` in base64url. */
export class Cursor {
  /** @param {LinkRow} row */
  static encode(row) {
    return Buffer.from(`${row.created_at}:${row.code}`).toString('base64url');
  }

  /** @param {string} cursor */
  static decode(cursor) {
    const m = /^(\d{1,16}):([A-Za-z0-9_-]{1,64})$/.exec(Buffer.from(cursor, 'base64url').toString());
    if (!m) throw new LinkError('INVALID_CURSOR', 'cursor is not valid');
    return { createdAt: Number(m[1]), code: m[2] };
  }
}
