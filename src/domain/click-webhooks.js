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
 * batches (one signed POST per URL per flush, every `CLICK_WEBHOOK_FLUSH_MS`, at most `MAX_BATCH`
 * events per POST, oldest first). The queue lives in SQLite (`WebhookQueueStore`), so a restart
 * delivers what was waiting. Delivery is at least once: a crash after the receiver answered but
 * before the batch was removed sends it again; each event carries its queue `seq` so a receiver can
 * drop repeats.
 *
 * Retries: a retryable failure (network, timeout, 408/425/429/5xx) keeps the batch and waits
 * `flushMs × 2^attempts` (at most `MAX_BACKOFF_MS`) before the next try of that URL; after
 * `MAX_ATTEMPTS` tries, or at once on any other failure, the batch is dropped and counted as `failed`.
 * Cap: each flush keeps at most `MAX_QUEUE` events per URL and drops the oldest beyond it, counted as
 * `dropped`. Nothing is retried forever and the table cannot grow without bound.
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
  static MAX_ATTEMPTS = 5;
  static MAX_BACKOFF_MS = 300_000;

  /**
   * @param {object} o
   * @param {string|null} o.secret       null = webhooks disabled.
   * @param {string[]} o.allowedHosts
   * @param {number} o.flushMs
   * @param {number} o.timeoutMs   Per POST: address lookup, connect and response together.
   * @param {import('../store/webhook-queue-store.js').WebhookQueueStore} o.queue  Durable queue.
   * @param {boolean} [o.allowInsecure]  http URLs and private addresses (ALLOW_INSECURE_URLS, local installs).
   * @param {NetGuard} [o.guard]         Injectable for tests.
   * @param {(target: Awaited<ReturnType<NetGuard['resolve']>>, method: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<unknown>} [o.send]
   * @param {{ warn: (obj: object, msg: string) => void }} [o.log]
   * @param {() => number} [o.now]
   */
  constructor({ secret, allowedHosts, flushMs, timeoutMs, queue, allowInsecure = false, guard, send, log, now }) {
    this.secret = secret;
    this.flushMs = flushMs;
    this.timeoutMs = timeoutMs;
    this.queue = queue;
    this.guard = guard ?? new NetGuard({ allowHttp: allowInsecure, allowPrivate: allowInsecure, allowedHosts });
    this.send = send ?? ((target, method, headers, body, ms) => HttpCaller.send(target, method, headers, body, ms, 'receiver'));
    this.log = log ?? { warn: () => {} };
    this.now = now ?? Date.now;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** @type {Promise<void>|null} */
    this.running = null;
    this.delivered = 0;
    this.failed = 0;
    this.dropped = 0;
    this.retried = 0;
  }

  get enabled() {
    return this.secret !== null;
  }

  /** Events waiting for delivery, over all URLs. */
  get pending() {
    return this.queue.pending();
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
    this.queue.push(url, event, this.now());
  }

  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => { void this.flush(); }, this.flushMs);
    this.timer.unref();
  }

  /** Deliver what is due; concurrent calls share one run. @returns {Promise<void>} */
  flush() {
    if (!this.running) this.running = this.#deliverAll().finally(() => { this.running = null; });
    return this.running;
  }

  /** Stop the timer and make one last delivery round of what is due (bounded by the request timeout); the rest stays queued. */
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
    await this.flush();
  }

  /** The wait after `attempts` failed tries of one URL. @param {number} attempts */
  backoffMs(attempts) {
    return Math.min(this.flushMs * 2 ** attempts, ClickWebhooks.MAX_BACKOFF_MS);
  }

  async #deliverAll() {
    const urls = this.queue.urls();
    for (const url of urls) this.dropped += this.queue.trim(url, ClickWebhooks.MAX_QUEUE);
    const now = this.now();
    await Promise.allSettled(urls.filter((url) => this.queue.target(url).nextAt <= now).map((url) => this.#deliver(url)));
    this.queue.pruneTargets();
  }

  /** @param {string} url */
  async #deliver(url) {
    const rows = this.queue.head(url, ClickWebhooks.MAX_BATCH);
    if (rows.length === 0) return;
    const lastSeq = rows[rows.length - 1].seq;
    const body = JSON.stringify({ events: rows.map((r) => ({ seq: r.seq, ...r.event })) });
    try {
      // One budget per POST: the address lookup races it and its time is taken from the request.
      const started = performance.now();
      const target = await this.guard.resolve(url, { signal: AbortSignal.timeout(this.timeoutMs) });
      const left = Math.floor(this.timeoutMs - (performance.now() - started));
      if (left <= 0) throw new NetGuardError('TIMEOUT', `receiver: the address lookup used the ${this.timeoutMs} ms budget`, { retryable: true, statusCode: 504 });
      const t = Math.floor(this.now() / 1000);
      const signature = Signer.sign(body, t, [/** @type {string} */ (this.secret)], { method: 'POST', path: `${target.url.pathname}${target.url.search}` });
      await this.send(target, 'POST', { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), 'user-agent': 'atc-shortlink-webhook', [ClickWebhooks.HEADER]: signature }, body, left);
      this.queue.remove(url, lastSeq);
      this.queue.clearTarget(url);
      this.delivered += rows.length;
    } catch (err) {
      const retryable = /** @type {{ retryable?: boolean }} */ (err).retryable === true;
      const attempts = this.queue.target(url).attempts + 1;
      if (retryable && attempts < ClickWebhooks.MAX_ATTEMPTS) {
        this.queue.setTarget(url, attempts, this.now() + this.backoffMs(attempts));
        this.retried += rows.length;
      } else {
        this.queue.remove(url, lastSeq);
        this.queue.clearTarget(url);
        this.failed += rows.length;
      }
      this.log.warn({ err: err instanceof Error ? err.message : String(err), host: ClickWebhooks.#host(url), events: rows.length, retryable, attempts }, 'click webhook delivery failed');
    }
  }

  /** @param {string} url */
  static #host(url) {
    try { return new URL(url).host; } catch { return ''; }
  }
}
