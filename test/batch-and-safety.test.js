import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UrlReputation } from '../src/domain/url-reputation.js';
import { RW_KEY, READ_KEY, bearer, buildApp, testConfig } from './helpers.js';

const quiet = { warn: () => {} };

/** Fake Safe Browsing endpoint: flags every URL containing "evil". @param {{ fail?: boolean, calls?: any[] }} [o] */
function fakeFetch(o = {}) {
  return /** @type {typeof fetch} */ (async (url, init) => {
    o.calls?.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    if (o.fail) throw new Error('network down');
    const entries = JSON.parse(String(init?.body)).threatInfo.threatEntries;
    const matches = entries.filter((/** @type {{ url: string }} */ e) => e.url.includes('evil')).map((/** @type {{ url: string }} */ e) => ({ threatType: 'SOCIAL_ENGINEERING', threat: { url: e.url } }));
    return new Response(JSON.stringify(matches.length ? { matches } : {}), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

test('config: SAFE_BROWSING_API_KEY is optional', () => {
  assert.equal(testConfig().safeBrowsingApiKey, null);
  const c = testConfig({ SAFE_BROWSING_API_KEY: 'abc', SAFE_BROWSING_TIMEOUT_MS: '1500' });
  assert.equal(c.safeBrowsingApiKey, 'abc');
  assert.equal(c.safeBrowsingTimeoutMs, 1500);
});

test('Safe Browsing: flagged URLs are refused on create and update, one lookup per request', async () => {
  const { app, service } = await buildApp();
  const calls = /** @type {any[]} */ ([]);
  service.reputation = new UrlReputation({ apiKey: 'k&1', timeoutMs: 1000, log: quiet, fetch: fakeFetch({ calls }) });
  const bad = await app.inject({ method: 'POST', url: '/v1/links', headers: bearer(RW_KEY), payload: { url: 'https://evil.example/login' } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error.code, 'URL_UNSAFE');
  assert.match(calls[0].url, /key=k%261$/);
  const ok = await app.inject({ method: 'POST', url: '/v1/links', headers: bearer(RW_KEY), payload: { url: 'https://good.example/' } });
  assert.equal(ok.statusCode, 201);
  const code = ok.json().link.code;
  const patch = await app.inject({ method: 'PATCH', url: `/v1/links/${code}`, headers: bearer(RW_KEY), payload: { url: 'https://evil.example/x' } });
  assert.equal(patch.json().error.code, 'URL_UNSAFE');
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/links/${code}`, headers: bearer(RW_KEY), payload: { note: 'n' } })).statusCode, 200);
  assert.equal(calls.length, 3, 'a patch without url does not call the API');
  assert.match((await app.inject({ url: '/metrics', headers: bearer(RW_KEY) })).body, /shortlink_safe_browsing_flagged_total 2/);
  await app.close();
});

test('Safe Browsing is fail-open: an unreachable API never blocks creation', async () => {
  const { app, service } = await buildApp();
  service.reputation = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log: quiet, fetch: fakeFetch({ fail: true }) });
  const res = await app.inject({ method: 'POST', url: '/v1/links', headers: bearer(RW_KEY), payload: { url: 'https://evil.example/' } });
  assert.equal(res.statusCode, 201);
  assert.equal(service.reputation.failures, 1);
  await app.close();
});

test('POST /v1/links/batch: per-item results, one Safe Browsing lookup, write role', async () => {
  const { app, service } = await buildApp();
  const calls = /** @type {any[]} */ ([]);
  service.reputation = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log: quiet, fetch: fakeFetch({ calls }) });
  const links = [
    { url: 'https://a.example/', slug: 'batch-a', tags: ['import'] },
    { url: 'https://evil.example/' },
    { url: 'ftp://nope.example/' },
    { url: 'https://b.example/', slug: 'batch-a' },
    { url: 'https://c.example/' },
  ];
  const res = await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.created, 2);
  assert.equal(body.failed, 3);
  assert.deepEqual(body.results.map((/** @type {any} */ r) => r.link?.code ?? r.error.code), ['batch-a', 'URL_UNSAFE', 'INVALID_URL', 'SLUG_TAKEN', body.results[4].link.code]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.threatInfo.threatEntries.length, 5);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(READ_KEY), payload: { links } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: [] } })).statusCode, 400);
  const many = Array.from({ length: 501 }, (_, i) => ({ url: `https://x.example/${i}` }));
  assert.equal((await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: many } })).statusCode, 400);
  const big = Array.from({ length: 300 }, (_, i) => ({ url: `https://x.example/${'p'.repeat(100)}/${i}` }));
  const bigRes = await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: big } });
  assert.equal(bigRes.json().created, 300, 'larger than BODY_LIMIT is fine on the batch route');
  await app.close();
});

test('Idempotency-Key: a retried create replays instead of making a second link', async () => {
  const { app } = await buildApp();
  const h = { ...bearer(RW_KEY), 'idempotency-key': 'create-link-1' };
  const a = await app.inject({ method: 'POST', url: '/v1/links', headers: h, payload: { url: 'https://example.com/a' } });
  const b = await app.inject({ method: 'POST', url: '/v1/links', headers: h, payload: { url: 'https://example.com/a' } });
  assert.deepEqual([a.statusCode, b.statusCode, b.headers['idempotent-replayed'], b.json().link.code], [201, 201, 'true', a.json().link.code]);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/links', headers: h, payload: { url: 'https://example.com/b' } })).json().error.code, 'IDEMPOTENCY_MISMATCH');
  await app.close();
});

test('regression: batch create accepts every field the single create does (utm, targets, domain, password, webhook)', async () => {
  const { app } = await buildApp({ PUBLIC_HOSTS: 'go.example', CLICK_WEBHOOK_SECRET: 's'.repeat(32), CLICK_WEBHOOK_ALLOWED_HOSTS: 'hooks.example' });
  const full = {
    url: 'https://a.example/p', permanent: true, expiresAt: '2099-01-01T00:00:00Z', maxClicks: 10, tags: ['t'], note: 'n',
    utm: 'fixed', utmParams: { utm_source: 'news' }, targets: [{ url: 'https://m.example/', match: { device: 'mobile' } }],
    domain: 'go.example', password: 'secret-pass', interstitial: true, webhookUrl: 'https://hooks.example/in',
  };
  const single = (await app.inject({ method: 'POST', url: '/v1/links', headers: bearer(RW_KEY), payload: { ...full, slug: 'one-full' } })).json().link;
  const res = await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: [{ ...full, slug: 'batch-full' }] } });
  assert.equal(res.statusCode, 200, res.body);
  const batched = res.json().results[0].link;
  const strip = (/** @type {any} */ l) => { const { code, shortUrl, previewUrl, qrUrl, createdAt, updatedAt, ...rest } = l; return rest; };
  assert.deepEqual(strip(batched), strip(single), 'same stored link either way');
  assert.deepEqual([batched.domain, batched.passwordProtected, batched.webhookUrl, batched.utm, batched.targets.length], ['go.example', true, 'https://hooks.example/in', 'fixed', 1]);
  const unknown = await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links: [{ url: 'https://a.example/', bogus: 1 }] } });
  assert.equal(unknown.statusCode, 400, 'unknown fields are refused the same way');
  await app.close();
});

/** Fake Safe Browsing endpoint with the real one's limit: more than 500 entries is a 400. @param {number[]} sizes @param {(n: number) => boolean} [fails] */
function limitedFetch(sizes, fails = () => false) {
  const flag = fakeFetch();
  return /** @type {typeof fetch} */ (async (url, init) => {
    const n = JSON.parse(String(init?.body)).threatInfo.threatEntries.length;
    const call = sizes.push(n);
    return n > 500 || fails(call) ? new Response('{}', { status: 400 }) : flag(url, init);
  });
}

test('Safe Browsing: a batch with more than 500 urls (targets included) is checked completely, 500 at a time', async (t) => {
  const { app, service } = await buildApp();
  t.after(() => app.close());
  /** @type {number[]} */
  const sizes = [];
  const reputation = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log: quiet, fetch: limitedFetch(sizes) });
  service.reputation = reputation;
  // 300 links with 3 targets each: 1 200 distinct urls, the listed one is a target of the last link.
  const links = Array.from({ length: 300 }, (_, i) => ({ url: `https://a.example/${i}`, targets: ['tr', 'de', 'fr'].map((lang) => ({ url: `https://${i === 299 && lang === 'fr' ? 'evil' : 'b'}.example/${lang}/${i}`, match: { lang } })) }));
  const res = await app.inject({ method: 'POST', url: '/v1/links/batch', headers: bearer(RW_KEY), payload: { links } });
  assert.deepEqual([res.json().created, res.json().failed, res.json().results[299].error?.code], [299, 1, 'URL_UNSAFE']);
  assert.deepEqual([sizes, reputation.failures, reputation.flagged], [[500, 500, 200], 0, 1]);
});

test('Safe Browsing: one failed lookup of several leaves only its own urls unchecked; fail-closed refuses the write', async () => {
  const urls = [...Array.from({ length: 1_000 }, (_, i) => `https://a.example/${i}`), 'https://evil.example/'];
  /** @type {any[]} */
  const warned = [];
  const log = { warn: (/** @type {object} */ o) => { warned.push(o); } };
  const open = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log, fetch: limitedFetch([], (call) => call === 1) });
  assert.deepEqual([...await open.check(urls)], [['https://evil.example/', 'SOCIAL_ENGINEERING']]);
  assert.deepEqual([open.failures, warned.length, warned[0].urls], [1, 1, 500]);
  const closed = new UrlReputation({ apiKey: 'k', timeoutMs: 1000, log, failClosed: true, fetch: limitedFetch([], (call) => call === 3) });
  await assert.rejects(closed.check(urls), { code: 'URL_CHECK_UNAVAILABLE' });
});
