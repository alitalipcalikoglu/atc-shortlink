/** @typedef {import('../db.js').Database} Database */

/**
 * The click webhook queue in SQLite: one row per event (`click_webhook_events`) and the retry state of
 * each receiver URL (`click_webhook_targets`). Events survive a restart; the order is `seq`.
 */
export class WebhookQueueStore {
  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    this.stmt = {
      insert: db.prepare('INSERT INTO click_webhook_events (url, event, created_at) VALUES (?, ?, ?)'),
      urls: db.prepare('SELECT DISTINCT url FROM click_webhook_events'),
      head: db.prepare('SELECT seq, event FROM click_webhook_events WHERE url = ? ORDER BY seq LIMIT ?'),
      remove: db.prepare('DELETE FROM click_webhook_events WHERE url = ? AND seq <= ?'),
      trim: db.prepare('DELETE FROM click_webhook_events WHERE url = ? AND seq <= (SELECT seq FROM click_webhook_events WHERE url = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)'),
      pending: db.prepare('SELECT COUNT(*) AS n FROM click_webhook_events'),
      target: db.prepare('SELECT attempts, next_at FROM click_webhook_targets WHERE url = ?'),
      setTarget: db.prepare('INSERT INTO click_webhook_targets (url, attempts, next_at) VALUES (?, ?, ?) ON CONFLICT (url) DO UPDATE SET attempts = excluded.attempts, next_at = excluded.next_at'),
      clearTarget: db.prepare('DELETE FROM click_webhook_targets WHERE url = ?'),
      orphanTargets: db.prepare('DELETE FROM click_webhook_targets WHERE url NOT IN (SELECT DISTINCT url FROM click_webhook_events)'),
    };
  }

  /** @param {string} url @param {object} event @param {number} now */
  push(url, event, now) {
    this.stmt.insert.run(url, JSON.stringify(event), now);
  }

  /** Receiver URLs with events waiting. @returns {string[]} */
  urls() {
    return /** @type {{ url: string }[]} */ (this.stmt.urls.all()).map((r) => r.url);
  }

  /** The oldest `limit` events of a URL. @param {string} url @param {number} limit @returns {{ seq: number, event: Record<string, unknown> }[]} */
  head(url, limit) {
    return /** @type {{ seq: number, event: string }[]} */ (this.stmt.head.all(url, limit)).map((r) => ({ seq: Number(r.seq), event: JSON.parse(r.event) }));
  }

  /** Remove a URL's events up to and including `seq`. @param {string} url @param {number} seq @returns {number} */
  remove(url, seq) {
    return Number(this.stmt.remove.run(url, seq).changes);
  }

  /** Keep only the newest `keep` events of a URL. @param {string} url @param {number} keep @returns {number} events dropped */
  trim(url, keep) {
    return Number(this.stmt.trim.run(url, url, keep).changes);
  }

  /** Events waiting over every URL. */
  pending() {
    return Number(/** @type {{ n: number }} */ (this.stmt.pending.get()).n);
  }

  /** @param {string} url @returns {{ attempts: number, nextAt: number }} */
  target(url) {
    const r = /** @type {{ attempts: number, next_at: number }|undefined} */ (this.stmt.target.get(url));
    return { attempts: Number(r?.attempts ?? 0), nextAt: Number(r?.next_at ?? 0) };
  }

  /** @param {string} url @param {number} attempts @param {number} nextAt */
  setTarget(url, attempts, nextAt) {
    this.stmt.setTarget.run(url, attempts, nextAt);
  }

  /** @param {string} url */
  clearTarget(url) {
    this.stmt.clearTarget.run(url);
  }

  /** Forget the retry state of URLs with nothing queued. */
  pruneTargets() {
    this.stmt.orphanTargets.run();
  }
}
