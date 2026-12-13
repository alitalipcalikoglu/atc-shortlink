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
  ];
}
