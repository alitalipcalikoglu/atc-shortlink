import { Config } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { Database } from './db.js';
import { ClickWebhooks } from './domain/click-webhooks.js';
import { UrlReputation } from './domain/url-reputation.js';
import { LinkService } from './domain/link-service.js';
import { Visitor } from './domain/visitor.js';
import { ShortlinkApi } from './http/shortlink-api.js';
import { Maintenance } from './maintenance.js';
import { ClickStore } from './store/click-store.js';
import { LinkStore } from './store/link-store.js';
import { WebhookQueueStore } from './store/webhook-queue-store.js';

/**
 * Composition root: wires configuration, storage, domain, HTTP and maintenance, and owns the
 * process lifecycle.
 */
export class Application {
  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.links = new LinkStore(this.db);
    this.clicks = new ClickStore(this.db);
    this.webhooks = new ClickWebhooks({ ...config.clickWebhook, queue: new WebhookQueueStore(this.db), allowInsecure: config.allowInsecureUrls, log: /** @type {any} */ (console) });
    this.service = new LinkService({
      db: this.db, links: this.links, clicks: this.clicks, visitor: new Visitor(config.hashSecret),
      reputation: config.safeBrowsingApiKey ? new UrlReputation({ apiKey: config.safeBrowsingApiKey, timeoutMs: config.safeBrowsingTimeoutMs, failClosed: config.safeBrowsingFailClosed, log: /** @type {any} */ (console) }) : null,
      webhooks: this.webhooks.enabled ? this.webhooks : null,
      options: { codeLength: config.codeLength, publicHost: config.publicHost, publicHosts: config.allHosts, blockedHosts: config.blockedHosts, maxUrlLength: config.maxUrlLength, defaultPermanent: config.defaultPermanent },
    });
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {Maintenance|null} */
    this.maintenance = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    const api = new ShortlinkApi({ config, audit: this.audit, service: this.service, links: this.links, clicks: this.clicks, db: this.db, version: this.version });
    const app = await api.build();
    this.app = app;
    if (this.service.reputation) this.service.reputation.log = app.log.child({ component: 'safe-browsing' });
    this.clicks.log = app.log.child({ component: 'click-log' });
    this.webhooks.log = app.log.child({ component: 'click-webhooks' });
    this.maintenance = new Maintenance({ clicks: this.clicks, log: app.log.child({ component: 'maintenance' }), options: { clickRetentionDays: config.clickRetentionDays, clickRawDays: config.clickRawDays } });
    this.clicks.start(config.clickFlushMs);
    this.webhooks.start();
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => this.maintenance?.stop(),
        () => this.app?.close(),
        () => this.clicks.close(),
        () => this.webhooks.stop(),
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.audit.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, publicBaseUrl: config.publicBaseUrl, links: this.links.counts(Date.now()) }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    this.maintenance.start();
    if (process.send) process.send('ready'); // PM2 wait_ready
  }

}
