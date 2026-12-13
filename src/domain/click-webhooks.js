import { HttpCaller, NetGuard, NetGuardError, Signer } from '@atc-web/atc-service-core/http';
import { LinkError } from './errors.js';

/**
 * @typedef {object} ClickEvent
 * @property {string} code
 * @property {string} at            ISO 8601.
 * @property {string|null} domain   Host the click came in on; null = the PUBLIC_BASE_URL host.
 * @property {string} device
 * @property {string|null} referrer
 * @property {string|null} country
 * @property {number|null} targetIndex
 * @property {string} visitor       Keyed hash, the same value as in the click log.
 */

/**
 * Click webhooks: every counted click of a link with a `webhookUrl` is queued and delivered in
 * batches (one signed POST per URL every `CLICK_WEBHOOK_FLUSH_MS`, at most `MAX_BATCH` events per
 * POST). Delivery is best effort: a retryable failure keeps the batch for the next flush (up to
 * `MAX_ATTEMPTS` tries), anything else drops it; a queue past `MAX_QUEUE` events per URL drops the
 * oldest. Both are counted in the metrics, never retried forever.
 *
 * Every POST carries `x-shortlink-signature: t=<unix>,v2=<hex>` over `"<t>.POST\n<path?query>\n<body>"`
 * (HMAC-SHA256 with `CLICK_WEBHOOK_SECRET`). The URL is checked against the SSRF rules twice: when
 * a link is saved (https, `CLICK_WEBHOOK_ALLOWED_HOSTS`) and before each delivery (the host must
 * resolve to public addresses only; the vetted address is pinned for the connection).
 */
export class ClickWebhooks {
  static HEADER = 'x-shortlink-signature';
  static MAX_BATCH = 500;
  static MAX_QUEUE = 5_000;
  static MAX_ATTEMPTS = 3;

  /**
   * @param {object} o
   * @param {string|null} o.secret       null = webhooks disabled.
   * @param {string[]} o.allowedHosts
   * @param {number} o.flushMs
   * @param {number} o.timeoutMs
   * @param {boolean} [o.allowInsecure]  http URLs and private addresses (ALLOW_INSECURE_URLS, local installs).
   * @param {NetGuard} [o.guard]         Injectable for tests.
   * @param {(target: Awaited<ReturnType<NetGuard['resolve']>>, method: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<unknown>} [o.send]
   * @param {{ warn: (obj: object, msg: string) => void }} [o.log]
   */
  constructor({ secret, allowedHosts, flushMs, timeoutMs, allowInsecure = false, guard, send, log }) {
    this.secret = secret;
    this.flushMs = flushMs;
    this.timeoutMs = timeoutMs;
    this.guard = guard ?? new NetGuard({ allowHttp: allowInsecure, allowPrivate: allowInsecure, allowedHosts });
    this.send = send ?? ((target, method, headers, body, ms) => HttpCaller.send(target, method, headers, body, ms, 'receiver'));
    this.log = log ?? { warn: () => {} };
    /** @type {Map<string, { events: ClickEvent[], attempts: number }>} */
    this.queues = new Map();
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** @type {Promise<void>|null} */
    this.running = null;
    this.delivered = 0;
    this.failed = 0;
    this.dropped = 0;
  }

  get enabled() {
    return this.secret !== null;
  }

  /** Events waiting for delivery, over all URLs. */
  get pending() {
    let n = 0;
    for (const q of this.queues.values()) n += q.events.length;
    return n;
  }

  /**
   * Static checks at save time. Returns the normalised URL.
   * @param {string} url
   */
  validate(url) {
    if (!this.enabled) throw new LinkError('WEBHOOKS_DISABLED', 'click webhooks are disabled (CLICK_WEBHOOK_SECRET is not set)');
    try {
      return this.guard.check(url).href;
    } catch (err) {
      if (err instanceof NetGuardError) throw new LinkError('INVALID_WEBHOOK_URL', `webhookUrl: ${err.message}`);
      throw err;
    }
  }

  /**
   * @param {string} url
   * @param {ClickEvent} event
   */
  enqueue(url, event) {
    if (!this.enabled) return;
    let q = this.queues.get(url);
    if (!q) { q = { events: [], attempts: 0 }; this.queues.set(url, q); }
    q.events.push(event);
    if (q.events.length > ClickWebhooks.MAX_QUEUE) { q.events.shift(); this.dropped += 1; }
  }

  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => { void this.flush(); }, this.flushMs);
    this.timer.unref();
  }

  /** Deliver what is queued; concurrent calls share one run. @returns {Promise<void>} */
  flush() {
    if (!this.running) this.running = this.#deliverAll().finally(() => { this.running = null; });
    return this.running;
  }

  /** Stop the timer and make one last delivery attempt (bounded by the request timeout). */
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
    await this.flush();
  }

  async #deliverAll() {
    const urls = [...this.queues.keys()];
    await Promise.allSettled(urls.map((url) => this.#deliver(url)));
  }

  /** @param {string} url */
  async #deliver(url) {
    const q = this.queues.get(url);
    if (!q || q.events.length === 0) { this.queues.delete(url); return; }
    const batch = q.events.splice(0, ClickWebhooks.MAX_BATCH);
    const body = JSON.stringify({ events: batch });
    try {
      const target = await this.guard.resolve(url);
      const t = Math.floor(Date.now() / 1000);
      const signature = Signer.sign(body, t, [/** @type {string} */ (this.secret)], { method: 'POST', path: `${target.url.pathname}${target.url.search}` });
      await this.send(target, 'POST', { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), 'user-agent': 'atc-shortlink-webhook', [ClickWebhooks.HEADER]: signature }, body, this.timeoutMs);
      this.delivered += batch.length;
      q.attempts = 0;
    } catch (err) {
      const retryable = /** @type {{ retryable?: boolean }} */ (err).retryable === true;
      q.attempts += 1;
      if (retryable && q.attempts < ClickWebhooks.MAX_ATTEMPTS) {
        q.events.unshift(...batch);
        const over = q.events.length - ClickWebhooks.MAX_QUEUE;
        if (over > 0) { q.events.splice(0, over); this.dropped += over; }
      } else {
        this.failed += batch.length;
        q.attempts = 0;
      }
      this.log.warn({ err: err instanceof Error ? err.message : String(err), host: ClickWebhooks.#host(url), events: batch.length, retryable }, 'click webhook delivery failed');
    }
    if (q.events.length === 0) this.queues.delete(url);
  }

  /** @param {string} url */
  static #host(url) {
    try { return new URL(url).host; } catch { return ''; }
  }
}
