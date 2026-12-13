/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').LinkRow} LinkRow */
/** @typedef {import('../types.js').ListFilter} ListFilter */

/** Persistence for links. */
export class LinkStore {
  static COLUMNS = 'code, url, permanent, enabled, expires_at, max_clicks, clicks, last_click_at, tags, note, created_by, created_at, updated_at, utm_mode, utm_params, targets, domain, password_hash, interstitial, webhook_url';

  /** Column values of a link that uses none of the v3 options (UTM passthrough, no targets, domain, gates or webhook). */
  static DEFAULTS = Object.freeze({ utm_mode: /** @type {import('../types.js').UtmMode} */ ('passthrough'), utm_params: null, targets: null, domain: null, password_hash: null, interstitial: 0, webhook_url: null });

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const C = LinkStore.COLUMNS;
    this.stmt = {
      insert: db.prepare(`INSERT INTO links (${C}) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      byCode: db.prepare(`SELECT ${C} FROM links WHERE code = ?`),
      update: db.prepare(`UPDATE links SET url = ?, permanent = ?, enabled = ?, expires_at = ?, max_clicks = ?, tags = ?, note = ?, updated_at = ?, utm_mode = ?, utm_params = ?, targets = ?, domain = ?, password_hash = ?, interstitial = ?, webhook_url = ? WHERE code = ?`),
      // Dedupe: the oldest link for the same normalised url on the same domain that still redirects.
      duplicate: db.prepare(`SELECT ${C} FROM links WHERE url = ? AND domain IS ? AND enabled = 1 AND (expires_at IS NULL OR expires_at > ?) AND (max_clicks IS NULL OR clicks < max_clicks) ORDER BY created_at, code LIMIT 1`),
      // Clicks per serving domain (null = the PUBLIC_BASE_URL host), raw rows plus rolled-up days, attributed to the link's current domain.
      byDomain: db.prepare(`SELECT l.domain AS domain, COUNT(DISTINCT l.code) AS links, SUM(t.n) AS n FROM (
          SELECT code, COUNT(*) AS n FROM clicks WHERE at >= ? AND device <> 'bot' GROUP BY code
          UNION ALL
          SELECT code, SUM(clicks) AS n FROM click_days WHERE day >= ? GROUP BY code
        ) t JOIN links l ON l.code = t.code GROUP BY l.domain ORDER BY n DESC`),
      remove: db.prepare(`DELETE FROM links WHERE code = ?`),
      hit: db.prepare(`UPDATE links SET clicks = clicks + 1, last_click_at = ? WHERE code = ?`),
      // The maxClicks correctness primitive: the increment and the "still allowed" check happen in
      // the SAME statement, so there is no read-then-write gap for two concurrent resolves to both
      // slip through. SQLite's own locking (WAL + busy_timeout, see db.js) serializes this across
      // every connection/process sharing the file — not just within one process.
      hitIfActive: db.prepare(`UPDATE links SET clicks = clicks + 1, last_click_at = ?
        WHERE code = ? AND enabled = 1 AND (expires_at IS NULL OR expires_at > ?) AND (max_clicks IS NULL OR clicks < max_clicks)`),
      counts: db.prepare(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN enabled = 1 AND (expires_at IS NULL OR expires_at > ?) AND (max_clicks IS NULL OR clicks < max_clicks) THEN 1 ELSE 0 END) AS active,
        SUM(clicks) AS clicks FROM links`),
      // Raw rows plus the rolled-up days (`click_days`), so a window longer than CLICK_RAW_DAYS does not undercount.
      top: db.prepare(`SELECT l.code, l.url, l.domain, SUM(t.n) AS n FROM (
          SELECT code, COUNT(*) AS n FROM clicks WHERE at >= ? AND device <> 'bot' GROUP BY code
          UNION ALL
          SELECT code, SUM(clicks) AS n FROM click_days WHERE day >= ? GROUP BY code
        ) t JOIN links l ON l.code = t.code GROUP BY l.code ORDER BY n DESC, l.code LIMIT ?`),
    };
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.cache = new Map();
  }

  /**
   * @param {Omit<LinkRow, 'clicks'|'last_click_at'>} row
   * @returns {LinkRow}
   */
  insert(row) {
    this.stmt.insert.run(row.code, row.url, row.permanent, row.enabled, row.expires_at, row.max_clicks, row.tags, row.note, row.created_by, row.created_at, row.updated_at,
      row.utm_mode, row.utm_params, row.targets, row.domain, row.password_hash, row.interstitial, row.webhook_url);
    return { ...row, clicks: 0, last_click_at: null };
  }

  /** @param {string} code */
  byCode(code) {
    return /** @type {LinkRow|undefined} */ (this.stmt.byCode.get(code));
  }

  /** @param {LinkRow} row */
  update(row) {
    this.stmt.update.run(row.url, row.permanent, row.enabled, row.expires_at, row.max_clicks, row.tags, row.note, row.updated_at,
      row.utm_mode, row.utm_params, row.targets, row.domain, row.password_hash, row.interstitial, row.webhook_url, row.code);
    return row;
  }

  /**
   * @param {string} url  Normalised.
   * @param {string|null} domain
   * @param {number} now
   */
  findDuplicate(url, domain, now) {
    return /** @type {LinkRow|undefined} */ (this.stmt.duplicate.get(url, domain, now));
  }

  /** @param {string} code */
  remove(code) {
    return Number(this.stmt.remove.run(code).changes) > 0;
  }

  /**
   * Increment the click counter; returns false when the row vanished meanwhile.
   * @param {string} code
   * @param {number} at
   */
  hit(code, at) {
    return Number(this.stmt.hit.run(at, code).changes) > 0;
  }

  /**
   * Atomically increments `clicks` only if the link is still active (enabled, unexpired, under
   * `max_clicks`) — the compare-and-increment that makes `maxClicks` correct under real
   * concurrency. `false` doesn't say WHY (not found vs. disabled vs. expired vs. exhausted); a
   * caller that needs the reason does a plain follow-up `byCode()` read, which is safe precisely
   * because it can no longer grant an extra click — the counting already happened, or didn't.
   * @param {string} code
   * @param {number} now
   */
  hitIfActive(code, now) {
    return Number(this.stmt.hitIfActive.run(now, code, now).changes) > 0;
  }

  /**
   * Newest first, keyset pagination on (created_at, code).
   * @param {ListFilter} f
   * @param {{ limit: number, before?: { createdAt: number, code: string }, now: number }} page
   * @returns {LinkRow[]}
   */
  list(f, { limit, before, now }) {
    /** @type {string[]} */
    const where = [];
    /** @type {(string|number)[]} */
    const params = [];
    if (f.q !== undefined) {
      where.push('(code LIKE ? ESCAPE \'\\\' OR url LIKE ? ESCAPE \'\\\')');
      const like = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      params.push(like, like);
    }
    if (f.tag !== undefined) { where.push('tags LIKE ? ESCAPE \'\\\''); params.push(`%${JSON.stringify(f.tag).replace(/[\\%_]/g, (m) => `\\${m}`)}%`); }
    if (f.createdBy !== undefined) { where.push('created_by = ?'); params.push(f.createdBy); }
    if (f.domain !== undefined) { where.push('domain IS ?'); params.push(/** @type {any} */ (f.domain)); }
    switch (f.status) {
      case 'active': where.push('enabled = 1 AND (expires_at IS NULL OR expires_at > ?) AND (max_clicks IS NULL OR clicks < max_clicks)'); params.push(now); break;
      case 'disabled': where.push('enabled = 0'); break;
      case 'expired': where.push('enabled = 1 AND expires_at IS NOT NULL AND expires_at <= ?'); params.push(now); break;
      case 'exhausted': where.push('enabled = 1 AND (expires_at IS NULL OR expires_at > ?) AND max_clicks IS NOT NULL AND clicks >= max_clicks'); params.push(now); break;
      default: break;
    }
    if (before) { where.push('(created_at < ? OR (created_at = ? AND code < ?))'); params.push(before.createdAt, before.createdAt, before.code); }
    const sql = `SELECT ${LinkStore.COLUMNS} FROM links ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, code DESC LIMIT ?`;
    let stmt = this.cache.get(sql);
    if (!stmt) { stmt = this.db.prepare(sql); this.cache.set(sql, stmt); }
    return /** @type {LinkRow[]} */ (stmt.all(...params, limit));
  }

  /** @param {number} now */
  counts(now) {
    const r = /** @type {{ total: number, active: number|null, clicks: number|null }} */ (this.stmt.counts.get(now));
    return { total: Number(r.total), active: Number(r.active ?? 0), clicks: Number(r.clicks ?? 0) };
  }

  /**
   * Most clicked links since `since`.
   * @param {number} since
   * @param {number} limit
   */
  top(since, limit) {
    // Rolled-up days are whole days: the first partial day of the window is counted from raw rows only, as in ClickStore.stats.
    const dayFrom = Math.ceil(since / 86_400_000) * 86_400_000;
    return /** @type {{ code: string, url: string, domain: string|null, n: number }[]} */ (this.stmt.top.all(since, dayFrom, limit)).map((r) => ({ code: r.code, url: r.url, domain: r.domain, clicks: Number(r.n) }));
  }

  /**
   * Clicks since `since` per serving domain (bots excluded).
   * @param {number} since
   */
  byDomain(since) {
    const dayFrom = Math.ceil(since / 86_400_000) * 86_400_000;
    return /** @type {{ domain: string|null, links: number, n: number }[]} */ (this.stmt.byDomain.all(since, dayFrom)).map((r) => ({ domain: r.domain, links: Number(r.links), clicks: Number(r.n) }));
  }
}
