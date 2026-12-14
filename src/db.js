import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE links (
      code          TEXT PRIMARY KEY,
      url           TEXT NOT NULL,
      permanent     INTEGER NOT NULL DEFAULT 0,
      enabled       INTEGER NOT NULL DEFAULT 1,
      expires_at    INTEGER,
      max_clicks    INTEGER,
      clicks        INTEGER NOT NULL DEFAULT 0,
      last_click_at INTEGER,
      tags          TEXT NOT NULL DEFAULT '[]',
      note          TEXT,
      created_by    TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX links_created ON links (created_at DESC, code);
    CREATE INDEX links_expires ON links (expires_at);

    CREATE TABLE clicks (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      code      TEXT NOT NULL REFERENCES links(code) ON DELETE CASCADE,
      at        INTEGER NOT NULL,
      visitor   TEXT NOT NULL,
      referrer  TEXT,
      device    TEXT NOT NULL
    );
    CREATE INDEX clicks_code_at ON clicks (code, at);
    CREATE INDEX clicks_at ON clicks (at);
    `,
    `
    -- Daily roll-up of click rows older than CLICK_RAW_DAYS: the raw log stays small, the history stays.
    CREATE TABLE click_days (
      code     TEXT NOT NULL REFERENCES links(code) ON DELETE CASCADE,
      day      INTEGER NOT NULL,
      clicks   INTEGER NOT NULL,
      bots     INTEGER NOT NULL,
      visitors INTEGER NOT NULL,
      PRIMARY KEY (code, day)
    );
    CREATE INDEX click_days_day ON click_days (day);
    `,
    `
    -- v3: UTM handling, targeting, per-link domains, password and interstitial gates, click webhooks.
    ALTER TABLE links ADD COLUMN utm_mode TEXT NOT NULL DEFAULT 'passthrough';
    ALTER TABLE links ADD COLUMN utm_params TEXT;
    ALTER TABLE links ADD COLUMN targets TEXT;
    ALTER TABLE links ADD COLUMN domain TEXT;
    ALTER TABLE links ADD COLUMN password_hash TEXT;
    ALTER TABLE links ADD COLUMN interstitial INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE links ADD COLUMN webhook_url TEXT;
    ALTER TABLE clicks ADD COLUMN target_index INTEGER;
    ALTER TABLE clicks ADD COLUMN country TEXT;
    -- dedupe lookups (same url + domain), per-domain statistics, export by time window
    CREATE INDEX links_url ON links (url, domain);
    CREATE INDEX links_domain ON links (domain);
    `,
    `
    -- v4: a click keeps the domain it was served on (NULL = the PUBLIC_BASE_URL host), so per-domain
    -- statistics stay right when a link moves to another domain. Existing rows take the link's current
    -- domain once. Daily roll-ups are kept per domain too ('' = the PUBLIC_BASE_URL host: part of the
    -- primary key, so not NULL); the table is rebuilt for the new key.
    ALTER TABLE clicks ADD COLUMN domain TEXT;
    UPDATE clicks SET domain = (SELECT domain FROM links WHERE links.code = clicks.code);
    CREATE TABLE click_days_next (
      code     TEXT NOT NULL REFERENCES links(code) ON DELETE CASCADE,
      day      INTEGER NOT NULL,
      domain   TEXT NOT NULL DEFAULT '',
      clicks   INTEGER NOT NULL,
      bots     INTEGER NOT NULL,
      visitors INTEGER NOT NULL,
      PRIMARY KEY (code, day, domain)
    );
    INSERT INTO click_days_next (code, day, domain, clicks, bots, visitors)
      SELECT d.code, d.day, COALESCE(l.domain, ''), d.clicks, d.bots, d.visitors FROM click_days d JOIN links l ON l.code = d.code;
    DROP TABLE click_days;
    ALTER TABLE click_days_next RENAME TO click_days;
    CREATE INDEX click_days_day ON click_days (day);

    -- Click webhook queue: events wait here, not in memory, so a restart delivers them. One row per
    -- event; per-URL retry state (attempts so far, earliest next try) in click_webhook_targets.
    CREATE TABLE click_webhook_events (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      url        TEXT NOT NULL,
      event      TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX click_webhook_events_url ON click_webhook_events (url, seq);
    CREATE TABLE click_webhook_targets (
      url      TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at  INTEGER NOT NULL DEFAULT 0
    );
    `,
  ];
}
