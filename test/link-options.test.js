import assert from 'node:assert/strict';
import { PasswordAttempts } from '../src/http/password-attempts.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NetGuard, Signer } from '@atc-web/atc-service-core/http';
import { Config, ConfigError } from '../src/config.js';
import { Database } from '../src/db.js';
import { ClickWebhooks } from '../src/domain/click-webhooks.js';
import { LinkError } from '../src/domain/errors.js';
import { LinkRouter } from '../src/domain/link-router.js';
import { LinkService } from '../src/domain/link-service.js';
import { PasswordHasher } from '../src/domain/password-hasher.js';
import { UrlReputation } from '../src/domain/url-reputation.js';
import { ClickExport } from '../src/http/click-export.js';
import { ClickStore } from '../src/store/click-store.js';
import { LinkStore } from '../src/store/link-store.js';
import { WebhookQueueStore } from '../src/store/webhook-queue-store.js';
import { READ_KEY, RW_KEY, WRITE_KEY, bearer, buildApp, testEnv } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const DESKTOP = { 'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/130' };
const MOBILE = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile Safari' };
const SECRET = 'c'.repeat(40);
const quiet = { warn: () => {} };

/** @param {import('fastify').FastifyInstance} app @param {object} payload */
async function create(app, payload) {
  return app.inject({ method: 'POST', url: '/v1/links', headers: bearer(RW_KEY), payload });
}

/**
 * A webhook queue with a public-resolving guard, a recording transport, a hand-moved clock and its own
 * database (pass `db` to reopen the same queue).
 * @param {{ fail?: 'retryable'|'fatal', db?: Database, clock?: { t: number } }} [o]
 */
function fakeWebhooks(o = {}) {
  /** @type {{ url: string, headers: Record<string, string>, body: string }[]} */
  const sent = [];
  const clock = o.clock ?? { t: Date.now() };
  const db = o.db ?? new Database(':memory:');
  const webhooks = new ClickWebhooks({
    secret: SECRET, allowedHosts: ['hooks.example'], flushMs: 60_000, timeoutMs: 1000, log: quiet, queue: new WebhookQueueStore(db), now: () => clock.t,
    guard: new NetGuard({ allowedHosts: ['hooks.example'], lookup: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]) }),
    transport: async (target, _method, headers, body) => {
      if (o.fail) throw Object.assign(new Error('receiver responded 503'), { retryable: o.fail === 'retryable' });
      sent.push({ url: target.url.href, headers, body });
      return { httpStatus: 200, response: '' };
    },
  });
  return { webhooks, sent, clock, db };
}

test('config: v3 variables have defaults and are validated', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual([c.publicHosts, c.abCookieDays, c.interstitialSeconds, c.passwordRateLimitMax, c.safeBrowsingFailClosed, c.allowInsecureUrls], [[], 30, 5, 10, false, false]);
  assert.deepEqual(c.clickWebhook, { secret: null, allowedHosts: [], flushMs: 5000, timeoutMs: 5000 });
  assert.deepEqual(c.allHosts, ['s.test']);
  const d = Config.fromEnv(testEnv({ PUBLIC_HOSTS: 'Go.Example, s.test,go.example', AB_COOKIE_DAYS: '7', INTERSTITIAL_SECONDS: '0', PASSWORD_RATE_LIMIT_MAX: '3', SAFE_BROWSING_FAIL_CLOSED: 'true', CLICK_WEBHOOK_SECRET: SECRET, CLICK_WEBHOOK_ALLOWED_HOSTS: 'hooks.example', CLICK_WEBHOOK_FLUSH_MS: '1000', CLICK_WEBHOOK_TIMEOUT_MS: '2000' }));
  assert.deepEqual(d.publicHosts, ['go.example', 's.test']);
  assert.deepEqual(d.allHosts, ['s.test', 'go.example'], 'the PUBLIC_BASE_URL host comes first, once');
  assert.deepEqual([d.abCookieDays, d.interstitialSeconds, d.passwordRateLimitMax, d.safeBrowsingFailClosed], [7, 0, 3, true]);
  assert.deepEqual(d.clickWebhook, { secret: SECRET, allowedHosts: ['hooks.example'], flushMs: 1000, timeoutMs: 2000 });
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ PUBLIC_HOSTS: 'https://go.example' }, /PUBLIC_HOSTS entry/);
  bad({ PUBLIC_HOSTS: 'go.example:8080' }, /PUBLIC_HOSTS entry/);
  bad({ AB_COOKIE_DAYS: '0' }, /AB_COOKIE_DAYS/);
  bad({ INTERSTITIAL_SECONDS: '61' }, /INTERSTITIAL_SECONDS/);
  bad({ PASSWORD_RATE_LIMIT_MAX: '0' }, /PASSWORD_RATE_LIMIT_MAX/);
  bad({ CLICK_WEBHOOK_SECRET: 'short', CLICK_WEBHOOK_ALLOWED_HOSTS: 'hooks.example' }, /CLICK_WEBHOOK_SECRET must be at least 32/);
  bad({ CLICK_WEBHOOK_SECRET: SECRET }, /needs CLICK_WEBHOOK_ALLOWED_HOSTS/);
  bad({ CLICK_WEBHOOK_SECRET: SECRET, CLICK_WEBHOOK_ALLOWED_HOSTS: 'hooks.example', CLICK_WEBHOOK_FLUSH_MS: '10' }, /CLICK_WEBHOOK_FLUSH_MS/);
  bad({ CLICK_WEBHOOK_TIMEOUT_MS: '100' }, /CLICK_WEBHOOK_TIMEOUT_MS/);
  bad({ SAFE_BROWSING_FAIL_CLOSED: 'maybe' }, /SAFE_BROWSING_FAIL_CLOSED/);
});

test('LinkRouter: UTM modes, target validation, weighted sticky choice, Accept-Language', () => {
  const q = new URLSearchParams('utm_source=news&utm_medium=mail&other=1');
  assert.equal(LinkRouter.applyUtm('https://a.example/p?utm_source=old&x=1', 'passthrough', null, q), 'https://a.example/p?utm_source=news&x=1&utm_medium=mail', 'only utm_* keys pass, incoming wins');
  assert.equal(LinkRouter.applyUtm('https://a.example/p?x=1', 'passthrough', null, undefined), 'https://a.example/p?x=1');
  assert.equal(LinkRouter.applyUtm('https://a.example/p?utm_source=old&x=1&UTM_Term=t', 'strip', null, q), 'https://a.example/p?x=1');
  assert.equal(LinkRouter.applyUtm('https://a.example/p?utm_source=old', 'fixed', '{"utm_source":"qr","utm_campaign":"spring"}', q), 'https://a.example/p?utm_source=qr&utm_campaign=spring');
  assert.throws(() => LinkRouter.utm('fixed', null), (e) => e instanceof LinkError && e.code === 'INVALID_UTM');
  assert.throws(() => LinkRouter.utm('strip', { utm_source: 'x' }), (e) => e instanceof LinkError && e.code === 'INVALID_UTM');
  assert.throws(() => LinkRouter.utm('fixed', { ref: 'x' }), (e) => e instanceof LinkError && e.code === 'INVALID_UTM');

  const id = (/** @type {string} */ u) => u;
  assert.equal(LinkRouter.targets([], id), null);
  assert.throws(() => LinkRouter.targets([{ url: 'https://b.example', weight: 0 }], id), (e) => e instanceof LinkError && e.code === 'INVALID_TARGETS');
  assert.throws(() => LinkRouter.targets([{ url: 'https://b.example', match: { device: 'tv' } }], id), (e) => e instanceof LinkError && e.code === 'INVALID_TARGETS');
  assert.throws(() => LinkRouter.targets(Array.from({ length: 21 }, () => ({ url: 'https://b.example' })), id), (e) => e instanceof LinkError && e.code === 'INVALID_TARGETS');
  const targets = LinkRouter.targets([{ url: 'https://tr.example', match: { country: 'tr' } }, { url: 'https://m.example', match: { device: ['mobile'], lang: 'EN' } }], id);
  assert.equal(targets, JSON.stringify([{ match: { country: ['TR'] }, url: 'https://tr.example', weight: 100 }, { match: { device: ['mobile'], lang: ['en'] }, url: 'https://m.example', weight: 100 }]));

  const row = /** @type {any} */ ({ code: 'abc', url: 'https://main.example/', utm_mode: 'passthrough', utm_params: null, targets });
  const ctx = (/** @type {object} */ o) => ({ country: null, device: 'desktop', lang: null, abKey: 'k', ...o });
  assert.deepEqual(LinkRouter.choose(row, ctx({ country: 'TR' })), { url: 'https://tr.example', targetIndex: 0, split: false });
  assert.deepEqual(LinkRouter.choose(row, ctx({ device: 'mobile', lang: 'en' })), { url: 'https://m.example', targetIndex: 1, split: false });
  assert.deepEqual(LinkRouter.choose(row, ctx({ device: 'mobile', lang: 'tr' })), { url: 'https://main.example/', targetIndex: null, split: false }, 'every criterion must fit; fallback is the main url');

  // A/B: one 30 % target, the rest stays on the main url; sticky per key, roughly the configured share.
  const ab = /** @type {any} */ ({ ...row, targets: JSON.stringify([{ match: {}, url: 'https://b.example/', weight: 30 }]) });
  const picks = Array.from({ length: 2000 }, (_, i) => LinkRouter.choose(ab, ctx({ abKey: `visitor-${i}` })));
  const share = picks.filter((p) => p.targetIndex === 0).length / picks.length;
  assert.ok(share > 0.25 && share < 0.35, `B share ${share}`);
  assert.ok(picks.every((p) => p.split));
  assert.deepEqual(LinkRouter.choose(ab, ctx({ abKey: 'visitor-7' })), picks[7], 'the same key keeps its variant');

  assert.equal(LinkRouter.language('tr-TR,tr;q=0.9,en;q=0.8'), 'tr');
  assert.equal(LinkRouter.language('en;q=0.5, de;q=0.9'), 'de');
  assert.equal(LinkRouter.language('*'), null);
  assert.equal(LinkRouter.language(undefined), null);
});

test('PasswordHasher: scrypt hash verifies in constant time, malformed hashes never match', async () => {
  const h = await PasswordHasher.hash('open sesame');
  assert.match(h, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await PasswordHasher.verify('open sesame', h), true);
  assert.equal(await PasswordHasher.verify('open sesam', h), false);
  assert.equal(await PasswordHasher.verify('x', 'plain'), false);
  assert.equal(await PasswordHasher.verify('x', 'scrypt$99999999$8$1$AA$AA'), false);
  assert.notEqual(await PasswordHasher.hash('open sesame'), h, 'salted');
});

test('API: UTM passthrough, strip and fixed on redirect', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  assert.equal((await create(app, { url: 'https://a.example/p?utm_source=old', slug: 'pass' })).statusCode, 201);
  assert.equal((await create(app, { url: 'https://a.example/p?utm_source=old&k=1', slug: 'strip', utm: 'strip' })).statusCode, 201);
  const fixed = await create(app, { url: 'https://a.example/p', slug: 'fixed', utm: 'fixed', utmParams: { utm_source: 'poster', utm_campaign: 'spring' } });
  assert.equal(fixed.statusCode, 201);
  assert.deepEqual([json(fixed).link.utm, json(fixed).link.utmParams], ['fixed', { utm_source: 'poster', utm_campaign: 'spring' }]);
  const loc = async (/** @type {string} */ url) => (await app.inject({ url, headers: DESKTOP })).headers.location;
  assert.equal(await loc('/pass?utm_source=tw&utm_medium=social&x=1'), 'https://a.example/p?utm_source=tw&utm_medium=social');
  assert.equal(await loc('/pass'), 'https://a.example/p?utm_source=old');
  assert.equal(await loc('/strip?utm_source=tw'), 'https://a.example/p?k=1');
  assert.equal(await loc('/fixed?utm_source=tw'), 'https://a.example/p?utm_source=poster&utm_campaign=spring');
  const bad = await create(app, { url: 'https://a.example/p', utm: 'strip', utmParams: { utm_source: 'x' } });
  assert.deepEqual([bad.statusCode, json(bad).error.code], [400, 'INVALID_UTM']);
  const patched = await app.inject({ method: 'PATCH', url: '/v1/links/fixed', headers: bearer(RW_KEY), payload: { utm: 'passthrough' } });
  assert.deepEqual([patched.statusCode, json(patched).link.utmParams], [200, null], 'leaving fixed mode drops the fixed values');
});

test('API: targeting by country, device and language; weighted A/B with a sticky sl_ab cookie; clicks record targetIndex', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const res = await create(app, {
    url: 'https://main.example/', slug: 'tgt', permanent: true,
    targets: [{ match: { country: 'TR' }, url: 'https://tr.example/' }, { match: { device: 'mobile' }, url: 'https://m.example/' }, { match: { lang: 'de' }, url: 'https://de.example/' }],
  });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(json(res).link.targets.length, 3);
  const go = (/** @type {Record<string, string>} */ h) => app.inject({ url: '/tgt', headers: { ...DESKTOP, ...h } });
  let r = await go({ 'x-geo-country': 'tr' });
  assert.deepEqual([r.statusCode, r.headers.location], [301, 'https://tr.example/']);
  assert.equal(r.headers['cache-control'], 'private, max-age=0, no-cache', 'a targeted link is never shared-cached, even when permanent');
  assert.equal(r.headers['set-cookie'], undefined, 'no cookie without a weighted draw');
  assert.equal((await go(MOBILE)).headers.location, 'https://m.example/');
  assert.equal((await go({ 'accept-language': 'de-DE,de;q=0.9' })).headers.location, 'https://de.example/');
  assert.equal((await go({ 'x-geo-country': 'Turkey' })).headers.location, 'https://main.example/', 'a malformed geo header is ignored');
  const st = json(await app.inject({ url: '/v1/links/tgt/stats', headers: bearer(READ_KEY) }));
  assert.deepEqual(st.byTarget, [{ targetIndex: null, clicks: 1 }, { targetIndex: 0, clicks: 1 }, { targetIndex: 1, clicks: 1 }, { targetIndex: 2, clicks: 1 }]);
  assert.deepEqual(st.byCountry, [{ country: 'TR', clicks: 1 }]);
  assert.ok(st.recent.some((/** @type {any} */ c) => c.targetIndex === 0 && c.country === 'TR'));

  const abRes = await create(app, { url: 'https://a.example/', slug: 'abtest', targets: [{ url: 'https://b.example/', weight: 50 }] });
  assert.equal(abRes.statusCode, 201, abRes.body);
  r = await app.inject({ url: '/abtest', headers: DESKTOP });
  const cookie = String(r.headers['set-cookie']);
  assert.match(cookie, /^sl_ab=[a-f0-9]{32}; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
  const value = cookie.split(';')[0];
  const first = r.headers.location;
  for (let i = 0; i < 5; i++) {
    const again = await app.inject({ url: '/abtest', headers: { ...DESKTOP, cookie: `x=1; ${value}` } });
    assert.equal(again.headers.location, first, 'sticky');
    assert.equal(again.headers['set-cookie'], undefined, 'an existing cookie is not re-set');
  }
  assert.equal((await app.inject({ url: '/abtest', headers: { 'user-agent': 'Googlebot/2.1' } })).headers['set-cookie'], undefined, 'bots get no cookie');
});

test('API: per-link domain from PUBLIC_HOSTS; served only on its host; stats and list by domain', async (t) => {
  const { app } = await buildApp({ PUBLIC_HOSTS: 'go.example' });
  t.after(() => app.close());
  const res = await create(app, { url: 'https://a.example/', slug: 'dom', domain: 'Go.Example' });
  assert.equal(res.statusCode, 201, res.body);
  assert.deepEqual([json(res).link.domain, json(res).link.shortUrl, json(res).link.qrUrl], ['go.example', 'https://go.example/dom', 'https://go.example/dom/qr']);
  assert.equal(json(await create(app, { url: 'https://a.example/', slug: 'prim', domain: 's.test' })).link.domain, null, 'the PUBLIC_BASE_URL host is stored as no domain');
  const bad = await create(app, { url: 'https://a.example/', domain: 'other.example' });
  assert.deepEqual([bad.statusCode, json(bad).error.code], [400, 'DOMAIN_NOT_ALLOWED']);
  const self = await create(app, { url: 'https://go.example/x' });
  assert.deepEqual([self.statusCode, json(self).error.code], [400, 'INVALID_URL'], 'a link may not point at one of our own hosts');

  assert.equal((await app.inject({ url: '/dom', headers: { ...DESKTOP, host: 'go.example' } })).statusCode, 302);
  assert.equal((await app.inject({ url: '/dom', headers: { ...DESKTOP, host: 's.test' } })).statusCode, 404, 'not reachable through another host');
  assert.equal((await app.inject({ url: '/prim', headers: { ...DESKTOP, host: 'go.example' } })).statusCode, 404);
  assert.equal((await app.inject({ url: '/prim', headers: { ...DESKTOP, host: '127.0.0.1:3006' } })).statusCode, 302, 'an internal host counts as the primary one');
  assert.equal(json(await app.inject({ url: '/v1/links/dom', headers: bearer(READ_KEY) })).link.clicks, 1, 'the refused host did not consume a click');

  const o = json(await app.inject({ url: '/v1/stats', headers: bearer(READ_KEY) }));
  assert.deepEqual(o.byDomain.map((/** @type {any} */ d) => [d.domain, d.clicks]).sort(), [['go.example', 1], ['s.test', 1]]);
  assert.equal(o.topLinks.find((/** @type {any} */ l) => l.code === 'dom').shortUrl, 'https://go.example/dom');
  const list = json(await app.inject({ url: '/v1/links?domain=go.example', headers: bearer(READ_KEY) }));
  assert.deepEqual(list.items.map((/** @type {any} */ l) => l.code), ['dom']);
  assert.deepEqual(json(await app.inject({ url: '/v1/links?domain=s.test', headers: bearer(READ_KEY) })).items.map((/** @type {any} */ l) => l.code), ['prim']);

  // Regression: a click keeps the domain it was served on; moving the link does not move its history.
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/links/dom', headers: bearer(RW_KEY), payload: { domain: null } })).statusCode, 200);
  const moved = json(await app.inject({ url: '/v1/stats', headers: bearer(READ_KEY) }));
  assert.deepEqual(moved.byDomain.map((/** @type {any} */ d) => [d.domain, d.clicks]).sort(), [['go.example', 1], ['s.test', 1]]);
  assert.deepEqual(json(await app.inject({ url: '/v1/info' })).hosts, ['s.test', 'go.example'], '/v1/info lists every serving host, the PUBLIC_BASE_URL host first');
});

test('regression: migration v4 backfills click domains from the link once, keeps roll-ups per domain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-mig-'));
  try {
    const path = join(dir, 'm.db');
    class V3 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 3); }
    const old = new V3(path);
    const day = Date.parse('2026-01-01T00:00:00Z');
    for (const [code, domain] of [['ma', 'go.example'], ['mb', null]]) {
      old.prepare(`INSERT INTO links (code, url, created_by, created_at, updated_at, domain) VALUES (?, 'https://a.example/', 'k', 0, 0, ?)`).run(code, domain);
      old.prepare(`INSERT INTO clicks (code, at, visitor, device) VALUES (?, ?, 'v', 'desktop')`).run(code, day + 1000);
      old.prepare(`INSERT INTO click_days (code, day, clicks, bots, visitors) VALUES (?, ?, 4, 1, 2)`).run(code, day - 86_400_000);
    }
    old.close();
    const db = new Database(path);
    assert.deepEqual(db.prepare('SELECT code, domain FROM clicks ORDER BY code').all().map((r) => [r.code, r.domain]), [['ma', 'go.example'], ['mb', null]]);
    assert.deepEqual(db.prepare('SELECT code, domain, clicks FROM click_days ORDER BY code').all().map((r) => [r.code, r.domain, r.clicks]), [['ma', 'go.example', 4], ['mb', '', 4]]);
    const links = new LinkStore(db);
    assert.deepEqual(links.byDomain(day - 2 * 86_400_000).map((d) => [d.domain, d.links, d.clicks]).sort(), [[null, 1, 5], ['go.example', 1, 5]]);
    db.prepare(`UPDATE links SET domain = NULL WHERE code = 'ma'`).run();
    assert.deepEqual(links.byDomain(day - 2 * 86_400_000).map((d) => [d.domain, d.clicks]).sort(), [[null, 5], ['go.example', 5]], 'the backfill ran once; a later move changes nothing');
    const clicks = new ClickStore(db);
    clicks.record({ code: 'ma', at: day + 2000, visitor: 'w', referrer: null, device: 'desktop', domain: null });
    clicks.rollup(day + 86_400_000);
    assert.deepEqual(db.prepare(`SELECT domain, clicks, visitors FROM click_days WHERE code = 'ma' AND day = ? ORDER BY domain`).all(day).map((r) => [r.domain, r.clicks, r.visitors]), [['', 1, 1], ['go.example', 1, 1]], 'a roll-up keeps each domain apart');
    assert.equal(clicks.stats('ma', day - 2 * 86_400_000).byDay.find((d) => d.day === '2026-01-01')?.clicks, 2, 'per-day stats add the domains up');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('API: password links answer a script-free form, verify on POST with a rate limit, count only after success', async (t) => {
  const { app } = await buildApp({ PASSWORD_RATE_LIMIT_MAX: '3' });
  t.after(() => app.close());
  const res = await create(app, { url: 'https://secret.example/doc', slug: 'locked', password: 'hunter22' });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(json(res).link.passwordProtected, true);
  assert.ok(!res.body.includes('scrypt') && !res.body.includes('hunter22'), 'neither the password nor its hash is ever returned');

  let r = await app.inject({ url: '/locked', headers: DESKTOP });
  assert.equal(r.statusCode, 200);
  // `form-action` also governs the redirect after the form: any value stops the visitor in Chrome or names the destination.
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.body, /<form method="post"/);
  assert.doesNotMatch(r.body, /<script|secret\.example/i, 'no script, no destination');
  assert.doesNotMatch((await app.inject({ url: '/locked+' })).body, /secret\.example/, 'the preview of a protected link does not reveal it');
  const head = await app.inject({ method: 'HEAD', url: '/locked', headers: DESKTOP });
  assert.deepEqual([head.statusCode, head.headers.location], [200, undefined]);

  const post = (/** @type {string} */ body) => app.inject({ method: 'POST', url: '/locked', headers: { ...DESKTOP, 'content-type': 'application/x-www-form-urlencoded' }, payload: body });
  r = await post('password=wrong');
  assert.equal(r.statusCode, 401);
  assert.match(r.body, /Wrong password/);
  assert.doesNotMatch(String(r.headers['content-security-policy']), /form-action/, 'the second attempt too');
  r = await post('password=hunter22');
  assert.deepEqual([r.statusCode, r.headers.location, r.headers['cache-control']], [303, 'https://secret.example/doc', 'no-store']);
  assert.equal(json(await app.inject({ url: '/v1/links/locked', headers: bearer(READ_KEY) })).link.clicks, 1, 'only the successful POST counted');
  assert.equal((await app.inject({ method: 'POST', url: '/locked', headers: { ...DESKTOP, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=hunter22&extra=1' })).statusCode, 400, 'unknown form fields are refused');
  assert.equal((await post('password=hunter22')).statusCode, 303, 'the refused form was no attempt');
  r = await post('password=hunter22');
  assert.equal(r.statusCode, 429, 'PASSWORD_RATE_LIMIT_MAX attempts per address and link');

  const off = await app.inject({ method: 'PATCH', url: '/v1/links/locked', headers: bearer(RW_KEY), payload: { password: null } });
  assert.equal(json(off).link.passwordProtected, false);
  assert.equal((await app.inject({ url: '/locked', headers: DESKTOP })).statusCode, 302);
  const short = await create(app, { url: 'https://a.example/', password: 'abc' });
  assert.equal(short.statusCode, 400);
});

test('API: interstitial page shows the destination, counts the click, forwards after INTERSTITIAL_SECONDS', async (t) => {
  const { app } = await buildApp({ INTERSTITIAL_SECONDS: '3' });
  t.after(() => app.close());
  assert.equal((await create(app, { url: 'https://far.example/a?b="c"', slug: 'inter', interstitial: true })).statusCode, 201);
  const r = await app.inject({ url: '/inter', headers: DESKTOP });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<meta http-equiv="refresh" content="3;url=https:\/\/far\.example\/a\?b=%22c%22">/);
  assert.match(r.body, /Continue to far\.example/);
  assert.doesNotMatch(r.body, /<script/i);
  assert.match(String(r.headers['content-security-policy']), /default-src 'none'.*form-action 'none'/);
  assert.equal(json(await app.inject({ url: '/v1/links/inter', headers: bearer(READ_KEY) })).link.clicks, 1);
  const head = await app.inject({ method: 'HEAD', url: '/inter', headers: DESKTOP });
  assert.equal(head.statusCode, 200);
  assert.equal(json(await app.inject({ url: '/v1/links/inter', headers: bearer(READ_KEY) })).link.clicks, 1, 'HEAD did not count');

  const { app: noWait } = await buildApp({ INTERSTITIAL_SECONDS: '0' });
  t.after(() => noWait.close());
  await create(noWait, { url: 'https://far.example/', slug: 'inter', interstitial: true });
  assert.doesNotMatch((await noWait.inject({ url: '/inter', headers: DESKTOP })).body, /http-equiv/);
});

test('click webhooks: validated on save, batched, signed with v2 over method, path and body; retry then drop', async (t) => {
  const { app: off } = await buildApp();
  t.after(() => off.close());
  const disabled = await create(off, { url: 'https://a.example/', webhookUrl: 'https://hooks.example/in' });
  assert.deepEqual([disabled.statusCode, json(disabled).error.code], [400, 'WEBHOOKS_DISABLED']);

  const env = { CLICK_WEBHOOK_SECRET: SECRET, CLICK_WEBHOOK_ALLOWED_HOSTS: 'hooks.example' };
  const { webhooks, sent } = fakeWebhooks();
  const { app } = await buildApp(env, { webhooks });
  t.after(() => app.close());
  assert.ok(json(await app.inject({ url: '/v1/info' })).capabilities.includes('click-webhooks'));
  for (const [url, code] of [['http://hooks.example/in', 'INVALID_WEBHOOK_URL'], ['https://evil.example/in', 'INVALID_WEBHOOK_URL'], ['https://u:p@hooks.example/in', 'INVALID_WEBHOOK_URL']]) {
    const r = await create(app, { url: 'https://a.example/', webhookUrl: url });
    assert.deepEqual([r.statusCode, json(r).error.code], [400, code], url);
  }
  assert.equal((await create(app, { url: 'https://a.example/', slug: 'hooked', webhookUrl: 'https://hooks.example/in?src=sl' })).statusCode, 201);
  await app.inject({ url: '/hooked', headers: { ...DESKTOP, 'x-geo-country': 'DE' } });
  await app.inject({ url: '/hooked', headers: MOBILE });
  assert.equal(webhooks.pending, 2);
  await webhooks.flush();
  assert.equal(sent.length, 1, 'one POST per URL per flush');
  const { events } = JSON.parse(sent[0].body);
  assert.deepEqual(events.map((/** @type {any} */ e) => [e.code, e.device, e.country, e.targetIndex]), [['hooked', 'desktop', 'DE', null], ['hooked', 'mobile', null, null]]);
  const sig = sent[0].headers['x-shortlink-signature'];
  assert.match(sig, /^t=\d+,v2=[0-9a-f]{64}$/);
  assert.equal(Signer.verify([SECRET], sent[0].body, sig, { scope: { method: 'POST', path: '/in?src=sl' } }), true);
  assert.equal(Signer.verify([SECRET], sent[0].body, sig, { scope: { method: 'POST', path: '/in' } }), false, 'the query is part of the signed path');
  assert.equal(webhooks.delivered, 2);
  assert.match((await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body, /shortlink_click_webhook_events_total\{result="delivered"\} 2/);

  const { webhooks: flaky, clock } = fakeWebhooks({ fail: 'retryable' });
  flaky.enqueue('https://hooks.example/in', /** @type {any} */ ({ code: 'x' }));
  await flaky.flush();
  assert.deepEqual([flaky.pending, flaky.retried], [1, 1], 'kept for a later try');
  await flaky.flush();
  assert.equal(flaky.retried, 1, 'not tried again before its backoff');
  for (let i = 2; i < ClickWebhooks.MAX_ATTEMPTS; i += 1) {
    clock.t += flaky.backoffMs(i - 1);
    await flaky.flush();
    assert.deepEqual([flaky.pending, flaky.retried], [1, i], `attempt ${i}: still kept`);
  }
  clock.t += flaky.backoffMs(ClickWebhooks.MAX_ATTEMPTS - 1);
  await flaky.flush();
  assert.deepEqual([flaky.pending, flaky.failed], [0, 1], `dropped after ${ClickWebhooks.MAX_ATTEMPTS} attempts`);
  assert.deepEqual([flaky.backoffMs(1), flaky.backoffMs(2), flaky.backoffMs(20)], [120_000, 240_000, ClickWebhooks.MAX_BACKOFF_MS], 'exponential, capped');
  const fatal = fakeWebhooks({ fail: 'fatal' }).webhooks;
  fatal.enqueue('https://hooks.example/in', /** @type {any} */ ({ code: 'x' }));
  await fatal.stop();
  assert.deepEqual([fatal.pending, fatal.failed], [0, 1], 'a non-retryable failure drops at once; stop() makes the last attempt');

  const privateGuard = new ClickWebhooks({ secret: SECRET, allowedHosts: ['hooks.example'], flushMs: 1000, timeoutMs: 1000, log: quiet, queue: new WebhookQueueStore(new Database(':memory:')), guard: new NetGuard({ allowedHosts: ['hooks.example'], lookup: /** @type {any} */ (async () => [{ address: '10.0.0.5', family: 4 }]) }), transport: async () => { throw new Error('must not be called'); } });
  privateGuard.enqueue('https://hooks.example/in', /** @type {any} */ ({ code: 'x' }));
  await privateGuard.flush();
  assert.equal(privateGuard.failed, 1, 'a host resolving to a private address is never contacted');
});

test('regression: click webhook events survive a restart and are delivered once, in order, with their seq', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-hooks-'));
  try {
    const path = join(dir, 'q.db');
    const first = fakeWebhooks({ fail: 'retryable', db: new Database(path) });
    for (const code of ['a', 'b', 'c']) first.webhooks.enqueue('https://hooks.example/in', /** @type {any} */ ({ code }));
    await first.webhooks.stop();
    assert.equal(first.webhooks.pending, 3, 'a failed delivery at shutdown keeps the events');
    first.db.close();
    const second = fakeWebhooks({ db: new Database(path), clock: { t: first.clock.t + 3_600_000 } });
    assert.equal(second.webhooks.pending, 3, 'the queue is on disk');
    await second.webhooks.flush();
    assert.equal(second.sent.length, 1);
    const events = JSON.parse(second.sent[0].body).events;
    assert.deepEqual(events.map((/** @type {any} */ e) => e.code), ['a', 'b', 'c']);
    assert.ok(events.every((/** @type {any} */ e, /** @type {number} */ i) => Number.isInteger(e.seq) && (i === 0 || e.seq > events[i - 1].seq)), 'each event carries its seq');
    assert.equal(second.webhooks.pending, 0);
    await second.webhooks.flush();
    assert.equal(second.sent.length, 1, 'delivered once');
    second.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('regression: the click webhook queue keeps at most MAX_QUEUE events per URL, dropping the oldest', async () => {
  const { webhooks, sent } = fakeWebhooks();
  const max = ClickWebhooks.MAX_QUEUE;
  for (let i = 0; i < max + 7; i += 1) webhooks.enqueue('https://hooks.example/in', /** @type {any} */ ({ code: `c${i}` }));
  await webhooks.flush();
  assert.equal(webhooks.dropped, 7);
  assert.equal(JSON.parse(sent[0].body).events[0].code, 'c7', 'the oldest go first');
  assert.equal(webhooks.pending, max - ClickWebhooks.MAX_BATCH);
});

test('click export: CSV and NDJSON streamed with download headers, time window, formula-safe cells', async (t) => {
  const { app, service, clicks } = await buildApp();
  t.after(() => app.close());
  service.create({ url: 'https://a.example/', slug: 'exp' }, 'shop', Date.parse('2026-01-01T00:00:00Z'));
  clicks.record({ code: 'exp', at: Date.parse('2026-01-02T10:00:00Z'), visitor: 'v1', referrer: 'news.example', device: 'desktop', target_index: null, country: 'TR' });
  clicks.record({ code: 'exp', at: Date.parse('2026-01-03T10:00:00Z'), visitor: 'v2', referrer: null, device: 'mobile', target_index: 1, country: null });
  let r = await app.inject({ url: '/v1/links/exp/clicks/export', headers: bearer(READ_KEY) });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(r.headers['content-disposition'], 'attachment; filename="exp-clicks.csv"');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.body, 'at,visitor,referrer,device,country,target_index\n2026-01-02T10:00:00.000Z,v1,news.example,desktop,TR,\n2026-01-03T10:00:00.000Z,v2,,mobile,,1\n');
  r = await app.inject({ url: '/v1/links/exp/clicks/export?format=ndjson&from=2026-01-03T00:00:00Z', headers: bearer(READ_KEY) });
  assert.equal(r.headers['content-type'], 'application/x-ndjson; charset=utf-8');
  assert.deepEqual(r.body.trim().split('\n').map((l) => JSON.parse(l)), [{ at: '2026-01-03T10:00:00.000Z', visitor: 'v2', referrer: null, device: 'mobile', country: null, targetIndex: 1 }]);
  assert.equal((await app.inject({ url: '/v1/links/exp/clicks/export?to=2026-01-02T00:00:00Z', headers: bearer(READ_KEY) })).body, ClickExport.CSV_HEADER, 'to is exclusive');
  for (const q of ['from=yesterday', 'from=2026-01-03T00:00:00Z&to=2026-01-02T00:00:00Z']) {
    const bad = await app.inject({ url: `/v1/links/exp/clicks/export?${q}`, headers: bearer(READ_KEY) });
    assert.deepEqual([bad.statusCode, json(bad).error.code], [400, 'INVALID_RANGE'], q);
  }
  assert.equal((await app.inject({ url: '/v1/links/nope/clicks/export', headers: bearer(READ_KEY) })).statusCode, 404);
  assert.equal((await app.inject({ url: '/v1/links/exp/clicks/export', headers: bearer(WRITE_KEY) })).statusCode, 403, 'export needs the read role');
  assert.equal((await app.inject({ url: '/v1/links/exp/clicks/export?format=xml', headers: bearer(READ_KEY) })).statusCode, 400);
  assert.equal(ClickExport.cell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(ClickExport.cell('-1'), "'-1");
  assert.equal(ClickExport.cell(null), '');
  const pages = [...clicks.exportPages('exp', 0, Date.now(), 1)];
  assert.equal(pages.length, 2, 'read page by page');
});

test('dedupe: an active link for the same normalised url and domain is returned (200, deduplicated: true)', async (t) => {
  const { app } = await buildApp({ PUBLIC_HOSTS: 'go.example' });
  t.after(() => app.close());
  const first = await create(app, { url: 'https://A.example/p', slug: 'orig' });
  assert.equal(first.statusCode, 201);
  let r = await create(app, { url: 'https://a.example/p', dedupe: true, slug: 'ignored' });
  assert.deepEqual([r.statusCode, json(r).link.code, json(r).deduplicated], [200, 'orig', true]);
  r = await create(app, { url: 'https://a.example/p', dedupe: true, domain: 'go.example' });
  assert.deepEqual([r.statusCode, json(r).deduplicated], [201, false], 'another domain is another link');
  r = await create(app, { url: 'https://a.example/p' });
  assert.equal(r.statusCode, 201, 'without dedupe a new code is made');
  assert.equal(json(r).deduplicated, undefined);
  await app.inject({ method: 'PATCH', url: '/v1/links/orig', headers: bearer(RW_KEY), payload: { enabled: false } });
  r = await create(app, { url: 'https://a.example/p', dedupe: true });
  assert.notEqual(json(r).link.code, 'orig', 'a disabled link is not reused');
  const batch = json(await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: [{ url: 'https://a.example/p', dedupe: true }] } }));
  assert.equal(batch.results[0].deduplicated, true);
});

test('SAFE_BROWSING_FAIL_CLOSED: an unreachable reputation API refuses the write with 503 URL_CHECK_UNAVAILABLE', async (t) => {
  const { app, service } = await buildApp();
  t.after(() => app.close());
  const failing = /** @type {typeof fetch} */ (async () => { throw new Error('network down'); });
  service.reputation = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log: quiet, fetch: failing, failClosed: true });
  const r = await create(app, { url: 'https://a.example/' });
  assert.deepEqual([r.statusCode, json(r).error.code], [503, 'URL_CHECK_UNAVAILABLE']);
  const batch = await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: [{ url: 'https://a.example/' }] } });
  assert.equal(batch.statusCode, 503);
  service.reputation = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log: quiet, fetch: failing });
  assert.equal((await create(app, { url: 'https://a.example/' })).statusCode, 201, 'fail-open stays the default');
  // Target urls are checked too.
  service.reputation = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log: quiet, fetch: /** @type {typeof fetch} */ (async (_u, init) => new Response(JSON.stringify({ matches: JSON.parse(String(init?.body)).threatInfo.threatEntries.filter((/** @type {any} */ e) => e.url.includes('evil')).map((/** @type {any} */ e) => ({ threatType: 'MALWARE', threat: { url: e.url } })) }), { status: 200 })) });
  const flagged = await create(app, { url: 'https://a.example/', targets: [{ url: 'https://evil.example/' }] });
  assert.deepEqual([flagged.statusCode, json(flagged).error.code], [400, 'URL_UNSAFE']);
});

test('API: the password form of a preview page posts to the link itself and keeps the query', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  await create(app, { url: 'https://secret.example/doc', slug: 'locked', password: 'hunter22' });
  const submit = async (/** @type {string} */ page) => {
    const html = (await app.inject({ url: page, headers: DESKTOP })).body;
    const action = String(/<form method="post" action="([^"]*)">/.exec(html)?.[1]).replaceAll('&amp;', '&');
    const target = new URL(action, new URL(page, 'https://s.test/'));
    return app.inject({ method: 'POST', url: `${target.pathname}${target.search}`, headers: { ...DESKTOP, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=hunter22' });
  };
  let r = await submit('/locked+');
  assert.deepEqual([r.statusCode, r.headers.location], [303, 'https://secret.example/doc']);
  r = await submit('/locked+?utm_source=news&utm_medium=mail');
  assert.deepEqual([r.statusCode, r.headers.location], [303, 'https://secret.example/doc?utm_source=news&utm_medium=mail']);
  r = await submit('/locked?utm_source=news');
  assert.equal(r.headers.location, 'https://secret.example/doc?utm_source=news');
  assert.doesNotMatch((await app.inject({ url: '/locked+?x="><b>', headers: DESKTOP })).body, /"><b>/, 'the query is escaped');
});

test('LinkService: prepare() is required for passwords; LinkStore.DEFAULTS describe a plain link', async () => {
  assert.deepEqual(await LinkService.prepare({}), {});
  await assert.rejects(LinkService.prepare({ password: 'abc' }), (e) => e instanceof LinkError && e.code === 'INVALID_PASSWORD');
  assert.equal(LinkStore.DEFAULTS.utm_mode, 'passthrough');
});

test('regression: a click webhook DNS lookup that outlives CLICK_WEBHOOK_TIMEOUT_MS fails as a retryable timeout at the deadline and sends nothing', async () => {
  let sent = 0;
  /** @type {any[]} */
  const warnings = [];
  const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '93.184.216.34', family: 4 }]), 600)));
  const webhooks = new ClickWebhooks({ secret: SECRET, allowedHosts: ['hooks.example'], flushMs: 1000, timeoutMs: 150, log: { warn: (o) => warnings.push(o) }, queue: new WebhookQueueStore(new Database(':memory:')), guard: new NetGuard({ allowedHosts: ['hooks.example'], lookup }), transport: async () => { sent += 1; } });
  webhooks.enqueue('https://hooks.example/in', /** @type {any} */ ({ code: 'x' }));
  const started = performance.now();
  await webhooks.flush();
  const took = performance.now() - started;
  assert.ok(took >= 140 && took < 500, `ended at the 150 ms budget, took ${Math.round(took)} ms`);
  assert.deepEqual([webhooks.retried, webhooks.pending, webhooks.delivered], [1, 1, 0], 'kept for a retry');
  assert.equal(warnings[0].retryable, true);
  assert.match(warnings[0].err, /^receiver timed out after 150ms resolving the address$/);
  await new Promise((r) => setTimeout(r, 650));
  assert.equal(sent, 0, 'nothing sent after the lookup finally answered');
});

test('API: password attempts cannot be reset by posting to other codes, and such posts are limited per address', async (t) => {
  const { app } = await buildApp({ PASSWORD_RATE_LIMIT_MAX: '3', REDIRECT_RATE_LIMIT_MAX: '6000' });
  t.after(() => app.close());
  await create(app, { url: 'https://secret.example/doc', slug: 'locked', password: 'hunter22' });
  const post = (/** @type {string} */ code, remoteAddress = '10.0.0.1') => app.inject({ method: 'POST', url: `/${code}`, remoteAddress, headers: { ...DESKTOP, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=wrong' });
  for (const expected of [401, 401, 401, 429]) assert.equal((await post('locked')).statusCode, expected);
  for (let i = 0; i < 5100; i++) assert.equal((await post(`junk-${i}`)).statusCode, 404);
  const again = await post('locked');
  assert.deepEqual([again.statusCode, json(again).error.code, Number(again.headers['retry-after']) > 0], [429, 'RATE_LIMITED', true]);
  assert.equal((await post('locked', '10.0.0.2')).statusCode, 401, 'another address has its own attempts');
  const strict = await buildApp({ REDIRECT_RATE_LIMIT_MAX: '5' });
  t.after(() => strict.app.close());
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await strict.app.inject({ method: 'POST', url: `/junk-${i}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=wrong' })).statusCode);
  assert.deepEqual(codes, [404, 404, 404, 404, 404, 429, 429]);
});

test('PasswordAttempts: the window ends 15 minutes after its first attempt, and old windows are forgotten', () => {
  let now = 0;
  const a = new PasswordAttempts({ max: 2, now: () => now });
  assert.deepEqual([a.take('ip', 'x'), a.take('ip', 'x'), a.take('ip', 'x')], [0, 0, 900]);
  now = PasswordAttempts.WINDOW_MS - 1000;
  assert.equal(a.take('ip', 'x'), 1);
  now += 1000;
  assert.deepEqual([a.take('ip', 'x'), a.take('ip', 'y')], [0, 0]);
});
