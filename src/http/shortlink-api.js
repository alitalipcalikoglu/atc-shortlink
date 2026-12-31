import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { HostName } from '../domain/host-name.js';
import { LinkError } from '../domain/errors.js';
import { LinkRouter } from '../domain/link-router.js';
import { LinkService } from '../domain/link-service.js';
import { Slug } from '../domain/slug.js';
import { QrCode, QrTooLongError } from '../qr/qr-code.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { ClickExport } from './click-export.js';
import { GatePage } from './gate-page.js';
import { PasswordAttempts } from './password-attempts.js';
import { PreviewPage } from './preview-page.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';
import { Visitor } from '../domain/visitor.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */
/** @typedef {import('fastify').FastifyReply} FastifyReply */

/**
 * HTTP surface: a public side (redirects, previews, QR images, rate limited per address) and a
 * management API under /v1 for callers holding an API key.
 */
export class ShortlinkApi {
  static READY_CACHE_MS = 10_000;
  static QR_CACHE = 'public, max-age=86400';
  static BATCH_BODY_LIMIT = 2 * 1024 * 1024;
  static FORM_BODY_LIMIT = 4096;
  static AB_COOKIE = 'sl_ab';
  static AB_VALUE = /^[a-f0-9]{32}$/;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {LinkService} deps.service
   * @param {import('../store/link-store.js').LinkStore} deps.links
   * @param {import('../store/click-store.js').ClickStore} deps.clicks
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   */
  constructor({ config, audit, service, links, clicks, db, version, logger }) {
    this.config = config;
    this.audit = audit;
    this.service = service;
    this.links = links;
    this.clicks = clicks;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
    this.passwordAttempts = new PasswordAttempts({ max: config.passwordRateLimitMax });
    this.views = new Views(config.publicBaseUrl);
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKeyId', '');
    app.decorateRequest('apiKeyRole', 'read');
    app.setErrorHandler(createErrorHandler(LinkError, {
      extra: (err, _request, reply) => {
        if (err instanceof QrTooLongError) { reply.code(400).send({ error: { code: 'QR_TOO_LONG', message: err.message } }); return true; }
        return false;
      },
    }));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: ShortlinkApi.READY_CACHE_MS });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-shortlink',
      version: this.version,
      capabilities: ['qr-codes', 'click-limits', 'utm', 'targeting', 'custom-domains', 'password-links', 'interstitial', 'click-export', 'dedupe', ...(this.service.webhooks ? ['click-webhooks'] : [])],
      schemaVersion: this.db.schemaVersion,
      // Every host a link may be served on: the PUBLIC_BASE_URL host first (a link's `domain: null`), then PUBLIC_HOSTS.
      extra: () => ({ hosts: this.config.allHosts }),
    });
    app.get('/robots.txt', { logLevel: 'warn' }, async (_request, reply) => {
      reply.type('text/plain; charset=utf-8').header('cache-control', 'public, max-age=86400');
      return 'User-agent: *\nDisallow: /\n';
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    await app.register((pub) => this.#registerPublic(pub));
    return app;
  }


  /**
   * QR image response with a strong ETag; identical content and options never re-encode on the client.
   * @param {FastifyRequest} request
   * @param {FastifyReply} reply
   * @param {string} text
   * @param {{ format?: string, scale?: string, margin?: string }} q
   */
  static qr(request, reply, text, q) {
    const format = q.format ?? 'svg';
    const scale = q.scale ? Number(q.scale) : 8;
    const margin = q.margin ? Number(q.margin) : 4;
    const etag = `"${createHash('sha1').update(`${format}|${scale}|${margin}|${text}`).digest('base64url')}"`;
    reply.header('cache-control', ShortlinkApi.QR_CACHE).header('etag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    const qr = new QrCode(text);
    if (format === 'png') return reply.type('image/png').send(qr.toPng({ scale, margin }));
    reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    return reply.type('image/svg+xml; charset=utf-8').send(qr.toSvg({ margin }));
  }

  /**
   * A patch body as the audit log may keep it: a new password is recorded as set or cleared, never its value.
   * @param {Record<string, unknown>|undefined} body
   */
  static redact(body) {
    if (!body || body.password === undefined) return body;
    return { ...body, password: body.password === null ? null : '[set]' };
  }

  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKeyId,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    // Role before body validation: a caller without the role learns nothing about the schema (403, not 400).
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const code = (/** @type {FastifyRequest} */ r) => /** @type {{ code: string }} */ (r.params).code;

    api.post('/links', { config: { idempotent: true, audit: AuditClient.route('atc-shortlink.link.create', (_r, b) => ({ type: 'link', id: b.link.code })) }, ...write, schema: { body: Schemas.create } }, async (request, reply) => {
      const body = /** @type {import('../types.js').LinkInput} */ (request.body);
      const extras = await LinkService.prepare(body);
      await s.assertSafe(LinkService.urlsOf(body));
      const { row, deduplicated } = s.createOrReuse(body, request.apiKeyId, Date.now(), extras);
      reply.header('location', `/v1/links/${row.code}`);
      if (deduplicated) return reply.code(200).send({ link: this.views.link(row), deduplicated: true });
      return reply.code(201).send({ link: this.views.link(row), ...(body.dedupe ? { deduplicated: false } : {}) });
    });

    api.post('/links/batch', {
      config: { idempotent: true, audit: AuditClient.route('atc-shortlink.link.batch', () => ({ type: 'links', id: 'batch' }), (_r, b) => ({ created: b?.created, failed: b?.failed, codes: (b?.results ?? []).filter((/** @type {any} */ x) => x.link).map((/** @type {any} */ x) => x.link.code) })) },
      ...write, bodyLimit: ShortlinkApi.BATCH_BODY_LIMIT, schema: { body: Schemas.batch },
    }, async (request) => {
      const results = await s.createBatch(/** @type {{ links: any[] }} */ (request.body).links, request.apiKeyId);
      const now = Date.now();
      const created = results.filter((x) => 'link' in x).length;
      return { created, failed: results.length - created, results: results.map((x) => ('link' in x ? { index: x.index, link: this.views.link(x.link, now), ...(x.deduplicated ? { deduplicated: true } : {}) } : x)) };
    });

    api.get('/links', { ...read, schema: { querystring: Schemas.listQuery } }, async (request) => {
      const q = /** @type {Record<string, string|undefined>} */ (request.query);
      const domain = q.domain === undefined ? undefined : (q.domain.toLowerCase() === this.config.publicHost ? null : q.domain.toLowerCase());
      const { items, nextCursor } = s.list({ q: q.q, tag: q.tag, status: /** @type {any} */ (q.status), createdBy: q.createdBy, domain }, { limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      const now = Date.now();
      return { items: items.map((r) => this.views.link(r, now)), nextCursor };
    });

    api.get('/links/:code', { ...read, schema: { params: Schemas.codeParams } }, async (request) => ({ link: this.views.link(s.get(code(request))) }));

    api.patch('/links/:code', { config: { audit: AuditClient.route('atc-shortlink.link.update', (r) => ({ type: 'link', id: /** @type {any} */ (r.params).code }), (r) => ({ patch: ShortlinkApi.redact(/** @type {Record<string, unknown>} */ (r.body)) })) }, ...write, schema: { params: Schemas.codeParams, body: Schemas.patch } }, async (request) => {
      const body = /** @type {import('../types.js').LinkPatch} */ (request.body);
      const extras = await LinkService.prepare(body);
      const urls = LinkService.urlsOf(body);
      if (urls.length) await s.assertSafe(urls);
      return { link: this.views.link(s.update(code(request), body, Date.now(), extras)) };
    });

    api.delete('/links/:code', { config: { audit: AuditClient.route('atc-shortlink.link.delete', (r) => ({ type: 'link', id: /** @type {any} */ (r.params).code })) }, ...write, schema: { params: Schemas.codeParams } }, async (request, reply) => {
      s.remove(code(request));
      return reply.code(204).send();
    });

    api.get('/links/:code/stats', { ...read, schema: { params: Schemas.codeParams, querystring: Schemas.daysQuery } }, async (request) => {
      const q = /** @type {{ days?: string }} */ (request.query);
      const st = s.stats(code(request), q.days ? Number(q.days) : 30);
      return { ...st, since: new Date(st.since).toISOString(), recent: st.recent.map(Views.click) };
    });

    // Streamed: rows are read from SQLite page by page as the client consumes them.
    api.get('/links/:code/clicks/export', { ...read, schema: { params: Schemas.codeParams, querystring: Schemas.exportQuery } }, async (request, reply) => {
      const q = /** @type {{ format?: 'csv'|'ndjson', from?: string, to?: string }} */ (request.query);
      const format = q.format ?? 'csv';
      const { row, pages } = s.exportClicks(code(request), { from: q.from, to: q.to });
      reply.header('content-disposition', `attachment; filename="${row.code}-clicks.${format}"`)
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .type(ClickExport.FORMATS[format]);
      return reply.send(Readable.from(ClickExport.lines(pages, format)));
    });

    api.get('/links/:code/qr', { ...read, schema: { params: Schemas.codeParams, querystring: Schemas.qrQuery } }, async (request, reply) => {
      const row = s.get(code(request));
      return ShortlinkApi.qr(request, reply, `${this.views.baseOf(row.domain)}/${row.code}`, /** @type {any} */ (request.query));
    });

    api.get('/qr', { ...read, schema: { querystring: Schemas.qrTextQuery } }, async (request, reply) => {
      const q = /** @type {{ text: string, format?: string, scale?: string, margin?: string }} */ (request.query);
      return ShortlinkApi.qr(request, reply, q.text, q);
    });

    api.get('/stats', { ...read, schema: { querystring: Schemas.daysQuery } }, async (request) => {
      const q = /** @type {{ days?: string }} */ (request.query);
      const o = s.overview(q.days ? Number(q.days) : 7);
      return {
        ...o, since: new Date(o.since).toISOString(),
        topLinks: o.topLinks.map((l) => ({ ...l, shortUrl: `${this.views.baseOf(l.domain)}/${l.code}` })),
        byDomain: o.byDomain.map((d) => ({ ...d, domain: d.domain ?? this.config.publicHost })),
      };
    });
  }

  /**
   * Visit facts for routing and the click log.
   * @param {FastifyRequest} request
   * @returns {import('../domain/link-service.js').Hit}
   */
  #hit(request) {
    const h = request.headers;
    const ua = h['user-agent'];
    const referer = h.referer;
    const country = h['x-geo-country'];
    const host = HostName.canonical(request.hostname);
    const q = request.url.indexOf('?');
    return {
      ip: request.ip,
      userAgent: typeof ua === 'string' ? ua.slice(0, 512) : '',
      referer: typeof referer === 'string' ? referer : undefined,
      // Set by the gateway (geo: true); anything that is not a two-letter code is ignored.
      country: typeof country === 'string' && /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : null,
      lang: LinkRouter.language(typeof h['accept-language'] === 'string' ? h['accept-language'].slice(0, 256) : undefined),
      abKey: this.#abCookieOf(request) ?? randomBytes(16).toString('hex'),
      query: q === -1 ? undefined : new URLSearchParams(request.url.slice(q + 1, q + 1 + 2048)),
      // A host outside PUBLIC_HOSTS (an internal name behind a proxy) counts as the PUBLIC_BASE_URL host.
      domain: host !== this.config.publicHost && this.config.publicHosts.includes(host) ? host : null,
    };
  }

  /** @param {FastifyRequest} request @returns {string|null} */
  #abCookieOf(request) {
    const raw = request.headers.cookie;
    if (typeof raw !== 'string') return null;
    for (const part of raw.split(';')) {
      const [k, v] = part.trim().split('=');
      if (k === ShortlinkApi.AB_COOKIE && v && ShortlinkApi.AB_VALUE.test(v)) return v;
    }
    return null;
  }

  /** @param {string} value */
  #abCookie(value) {
    const secure = this.config.publicBaseUrl.startsWith('https:') ? '; Secure' : '';
    return `${ShortlinkApi.AB_COOKIE}=${value}; Max-Age=${this.config.abCookieDays * 86_400}; Path=/; HttpOnly; SameSite=Lax${secure}`;
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const now = Date.now();
      const c = this.links.counts(now);
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP shortlink_links Links by state.',
        '# TYPE shortlink_links gauge',
        `shortlink_links{state="active"} ${c.active}`,
        `shortlink_links{state="inactive"} ${c.total - c.active}`,
        ...(this.service.reputation ? [
          '# HELP shortlink_safe_browsing_failures_total Safe Browsing lookups that failed (urls accepted unchecked).', '# TYPE shortlink_safe_browsing_failures_total counter', `shortlink_safe_browsing_failures_total ${this.service.reputation.failures}`,
          '# HELP shortlink_safe_browsing_flagged_total URLs Safe Browsing flagged.', '# TYPE shortlink_safe_browsing_flagged_total counter', `shortlink_safe_browsing_flagged_total ${this.service.reputation.flagged}`,
        ] : []),
        ...(this.service.webhooks ? [
          '# HELP shortlink_click_webhook_events_total Click webhook events by outcome.', '# TYPE shortlink_click_webhook_events_total counter',
          `shortlink_click_webhook_events_total{result="delivered"} ${this.service.webhooks.delivered}`,
          `shortlink_click_webhook_events_total{result="failed"} ${this.service.webhooks.failed}`,
          `shortlink_click_webhook_events_total{result="dropped"} ${this.service.webhooks.dropped}`,
          `shortlink_click_webhook_events_total{result="retried"} ${this.service.webhooks.retried}`,
          '# HELP shortlink_click_webhook_pending Click webhook events waiting for delivery.', '# TYPE shortlink_click_webhook_pending gauge', `shortlink_click_webhook_pending ${this.service.webhooks.pending}`,
        ] : []),
        '# HELP shortlink_clicks_total Counted clicks over all links (bots excluded).',
        '# TYPE shortlink_clicks_total gauge',
        `shortlink_clicks_total ${c.clicks}`,
        '# HELP shortlink_clicks_last_hour Click log rows in the last hour (bots included).',
        '# TYPE shortlink_clicks_last_hour gauge',
        `shortlink_clicks_last_hour ${this.clicks.countSince(now - 3_600_000)}`,
        '# HELP shortlink_click_rows Rows in the click log.',
        '# TYPE shortlink_click_rows gauge',
        `shortlink_click_rows ${this.clicks.count()}`,
        '# HELP shortlink_click_rows_dropped_total Click log rows given up because the database refused them for too long (the click counters are not affected).',
        '# TYPE shortlink_click_rows_dropped_total counter',
        `shortlink_click_rows_dropped_total ${this.clicks.dropped}`,
        ...AuditMetrics.lines(this.audit),
        '# HELP shortlink_process_uptime_seconds Process uptime.',
        '# TYPE shortlink_process_uptime_seconds gauge',
        `shortlink_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }

  /**
   * Public routes: no key, rate limited per client address.
   * @param {FastifyInstance} pub
   */
  async #registerPublic(pub) {
    await pub.register(rateLimit, {
      max: this.config.redirectRateLimitMax,
      timeWindow: '1 minute',
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;

    /** Public codes are looked up only when they have the shape of a code; anything else is simply unknown. */
    const codeOf = (/** @type {FastifyRequest} */ request) => {
      const raw = /** @type {{ code: string }} */ (request.params).code;
      const preview = raw.endsWith('+');
      const code = preview ? raw.slice(0, -1) : raw;
      if (!Slug.isValid(code)) throw new LinkError('LINK_NOT_FOUND', 'link not found');
      return { code, preview };
    };

    pub.get('/:code/qr', { schema: { params: Schemas.publicParams, querystring: Schemas.qrQuery }, logLevel: 'warn' }, async (request, reply) => {
      const { row } = s.peek(codeOf(request).code, this.#hit(request));
      return ShortlinkApi.qr(request, reply, `${this.views.baseOf(row.domain)}/${row.code}`, /** @type {any} */ (request.query));
    });

    // The password form posts back here: urlencoded, small, in this scope only.
    pub.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: ShortlinkApi.FORM_BODY_LIMIT }, (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(/** @type {string} */ (body))));
    });

    const gate = (/** @type {FastifyReply} */ reply, /** @type {number} */ status, /** @type {string} */ html, csp = GatePage.PASSWORD_CSP) => reply.code(status)
      .header('content-security-policy', csp).header('referrer-policy', 'no-referrer').header('x-frame-options', 'DENY').header('cache-control', 'no-store')
      .type('text/html; charset=utf-8').send(html);

    /** Count the visit and answer it: a redirect, or the interstitial page. */
    const visit = (/** @type {FastifyRequest} */ request, /** @type {FastifyReply} */ reply, /** @type {string} */ code, /** @type {import('../domain/link-service.js').Hit} */ hit, /** @type {boolean} */ afterForm) => {
      const r = s.follow(code, hit);
      if (r.split && hit.abKey && !this.#abCookieOf(request) && Visitor.device(hit.userAgent ?? '') !== 'bot') reply.header('set-cookie', this.#abCookie(hit.abKey));
      if (r.interstitial) {
        const row = this.links.byCode(code);
        return gate(reply, 200, GatePage.interstitial({ shortUrl: `${this.views.baseOf(row?.domain ?? null)}/${code}`, url: r.url, seconds: this.config.interstitialSeconds }), GatePage.CSP);
      }
      reply.header('referrer-policy', 'no-referrer-when-downgrade');
      // A redirect after the password form is per visitor: never cached, always 303 (the form was a POST).
      if (afterForm) return reply.header('cache-control', 'no-store').redirect(r.url, 303);
      // A targeted or A/B link answers differently per visitor: never shared-cached.
      const shared = r.permanent && this.config.permanentCacheSec > 0 && this.links.byCode(code)?.targets === null;
      reply.header('cache-control', shared ? `public, max-age=${this.config.permanentCacheSec}` : 'private, max-age=0, no-cache');
      return reply.redirect(r.url, r.permanent ? 301 : 302);
    };

    const follow = async (/** @type {FastifyRequest} */ request, /** @type {FastifyReply} */ reply) => {
      const { code, preview } = codeOf(request);
      const hit = this.#hit(request);
      if (preview) {
        const row = this.links.byCode(code);
        if (!row || (row.domain ?? null) !== hit.domain) throw new LinkError('LINK_NOT_FOUND', 'link not found');
        // A protected link's destination is the secret: its preview is the password form, which posts to the link (`/code`, query kept).
        if (row.password_hash !== null) {
          const q = request.url.indexOf('?');
          return gate(reply, 200, GatePage.password({ shortUrl: `${this.views.baseOf(row.domain)}/${code}`, action: `${code}${q === -1 ? '' : request.url.slice(q)}` }));
        }
        const v = this.views.link(row);
        reply.header('content-security-policy', PreviewPage.CSP).header('referrer-policy', 'no-referrer').header('x-frame-options', 'DENY');
        return reply.type('text/html; charset=utf-8').send(PreviewPage.render(v));
      }
      const candidate = this.links.byCode(code);
      if (candidate && candidate.password_hash !== null) {
        const { row } = s.peek(code, hit);
        return gate(reply, 200, GatePage.password({ shortUrl: `${this.views.baseOf(row.domain)}/${code}` }));
      }
      return visit(request, reply, code, hit, false);
    };
    // GET only: Fastify would otherwise answer HEAD through this handler and count a click.
    pub.get('/:code', { schema: { params: Schemas.publicParams }, exposeHeadRoute: false }, follow);

    // HEAD answers what GET would, without counting a click or setting the A/B cookie.
    pub.head('/:code', { schema: { params: Schemas.publicParams } }, async (request, reply) => {
      const { code, preview } = codeOf(request);
      const hit = this.#hit(request);
      const { row, resolution } = s.peek(code, hit);
      if (preview || row.password_hash !== null || resolution.interstitial) {
        return reply.code(200).header('cache-control', 'no-store').type('text/html; charset=utf-8').send();
      }
      reply.header('referrer-policy', 'no-referrer-when-downgrade');
      reply.header('cache-control', 'private, max-age=0, no-cache');
      return reply.redirect(resolution.url, resolution.permanent ? 301 : 302);
    });

    pub.post('/:code', {
      schema: { params: Schemas.publicParams, body: Schemas.passwordForm },
      bodyLimit: ShortlinkApi.FORM_BODY_LIMIT,
    }, async (request, reply) => {
      const { code, preview } = codeOf(request);
      if (preview) throw new LinkError('LINK_NOT_FOUND', 'link not found');
      const hit = this.#hit(request);
      const { row } = s.peek(code, hit);
      const shortUrl = `${this.views.baseOf(row.domain)}/${code}`;
      if (row.password_hash === null) return reply.code(303).header('cache-control', 'no-store').redirect(`/${code}`, 303);
      const { password } = /** @type {{ password: string }} */ (request.body);
      const retryAfter = this.passwordAttempts.take(request.ip, code);
      if (retryAfter) {
        reply.header('retry-after', String(retryAfter));
        throw new LinkError('RATE_LIMITED', `too many password attempts, retry in ${Math.ceil(retryAfter / 60)} minutes`);
      }
      if (!(await LinkService.checkPassword(row, password))) return gate(reply, 401, GatePage.password({ shortUrl, error: 'Wrong password.' }));
      return visit(request, reply, code, hit, true);
    });
  }
}
