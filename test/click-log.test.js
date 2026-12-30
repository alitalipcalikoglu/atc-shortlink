import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ClickWebhooks } from '../src/domain/click-webhooks.js';
import { ClickStore } from '../src/store/click-store.js';
import { WebhookQueueStore } from '../src/store/webhook-queue-store.js';
import { READ_KEY, bearer, buildApp, testService } from './helpers.js';

const DESKTOP = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36' };
/** @param {number} at @param {string} [code] */
const click = (at, code = 'spring') => ({ code, at, visitor: `v${at}`, referrer: null, device: /** @type {const} */ ('desktop'), target_index: null, country: null, domain: null });

/** Makes every transaction fail until the returned function is called, as a locked database does. @param {any} db */
function lock(db) {
  const real = db.transaction;
  db.transaction = () => { throw new Error('database is locked'); };
  return () => { db.transaction = real; };
}

test('a failed flush keeps the click rows and never fails the redirect', async (t) => {
  const { app, service, clicks, db } = await buildApp({ REDIRECT_RATE_LIMIT_MAX: '100000' });
  t.after(() => app.close());
  service.create({ url: 'https://a.example/', slug: 'spring' }, 'x');
  const unlock = lock(db);
  for (let i = 0; i < ClickStore.MAX_BUFFER + 5; i++) assert.equal((await app.inject({ url: '/spring', headers: DESKTOP })).statusCode, 302);
  assert.throws(() => clicks.flush(), /database is locked/);
  unlock();
  assert.equal(clicks.flush(), ClickStore.MAX_BUFFER + 5, 'every click is written once the database answers again');
  assert.equal(clicks.count(), ClickStore.MAX_BUFFER + 5);
  assert.equal(clicks.flush(), 0, 'and only once');
});

test('while flushes fail the click buffer is bounded: the oldest rows are dropped and counted, and not every click retries', async (t) => {
  const { app, service, clicks, db } = await buildApp();
  t.after(() => app.close());
  service.create({ url: 'https://a.example/', slug: 'spring' }, 'x');
  /** @type {object[]} */
  const warned = [];
  clicks.log = { warn: (o) => { warned.push(o); } };
  const unlock = lock(db);
  for (let i = 1; i <= ClickStore.MAX_PENDING + 3; i++) clicks.record(click(i));
  assert.deepEqual([clicks.buffer.length, clicks.dropped, clicks.buffer[0].at], [ClickStore.MAX_PENDING, 3, 4]);
  assert.equal(warned.length, ClickStore.MAX_PENDING / ClickStore.MAX_BUFFER, 'one try per MAX_BUFFER rows');
  unlock();
  assert.match((await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body, /^shortlink_click_rows_dropped_total 3$/m);
});

test('recent clicks and the export follow an index: no sort over the rows of a link', () => {
  const { service, clicks, db } = testService();
  service.create({ url: 'https://a.example/', slug: 'spring' }, 'x');
  for (const name of /** @type {const} */ (['recent', 'exportPage'])) {
    const sql = clicks.stmt[name].sourceSQL;
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...['spring', 1, 1, 1, 1].slice(0, (sql.match(/\?/g) ?? []).length)).map((r) => String(r.detail)).join('; ');
    assert.match(plan, /USING INDEX clicks_code_at/, name);
    assert.doesNotMatch(plan, /TEMP B-TREE/, name);
  }
  // Rows of one millisecond span pages: each comes exactly once, in time order, inside [from, to).
  for (const at of [5, 5, 5, 7, 7, 6, 9, 4]) clicks.record(click(at));
  assert.deepEqual([...clicks.exportPages('spring', 5, 9, 2)].map((p) => p.map((c) => Number(c.at))), [[5, 5], [5, 6], [7, 7]]);
  assert.deepEqual(clicks.recent('spring', 3).map((c) => Number(c.at)), [9, 7, 7]);
});

test('a database error in the click webhook round is logged, not an unhandled rejection that stops the service', async (t) => {
  const { db } = testService();
  /** @type {any[]} */
  const warned = [];
  const queue = new WebhookQueueStore(db);
  queue.urls = () => { throw new Error('database is locked'); };
  const hooks = new ClickWebhooks({ secret: 's'.repeat(32), allowedHosts: [], flushMs: 5, timeoutMs: 500, queue, log: { warn: (o) => { warned.push(o); } } });
  t.after(() => { if (hooks.timer) clearInterval(hooks.timer); });
  hooks.start();
  const until = Date.now() + 2_000;
  while (!warned.length && Date.now() < until) await sleep(5);
  assert.equal(warned[0]?.err, 'database is locked');
});
