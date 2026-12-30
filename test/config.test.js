import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults, roles, public host', () => {
  const c = Config.fromEnv(testEnv());
  assert.equal(c.port, 0);
  assert.equal(c.codeLength, 7);
  assert.equal(c.publicBaseUrl, 'https://s.test');
  assert.equal(c.publicHost, 's.test');
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['shop', 'readwrite'], ['console', 'read'], ['worker', 'write']]);
  assert.deepEqual(Config.fromEnv(testEnv({ BLOCKED_HOSTS: 'Evil.example, bad.test' })).blockedHosts, ['evil.example', 'bad.test']);
  assert.ok(Object.isFrozen(c));
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ SHORTLINK_API_KEYS: '' }, /SHORTLINK_API_KEYS is required/);
  bad({ SHORTLINK_API_KEYS: 'shop:short' }, /at least 32/);
  bad({ SHORTLINK_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  bad({ PUBLIC_BASE_URL: 'http://s.local' }, /ALLOW_INSECURE_URLS/);
  assert.deepEqual(Config.fromEnv(testEnv({ SHORTLINK_API_KEYS: `ops:${'z'.repeat(40)}:admin` })).apiKeys.map((k) => k.role), ['admin'], 'admin is a role');
  assert.equal(Config.fromEnv(testEnv({ PUBLIC_BASE_URL: 'http://s.local', ALLOW_INSECURE_URLS: 'true' })).publicBaseUrl, 'http://s.local');
  bad({ PUBLIC_BASE_URL: 'https://s.test/path' }, /bare origin/);
  bad({ PUBLIC_BASE_URL: 'ftp://s.test' }, /must use https/);
  bad({ PUBLIC_BASE_URL: 'https://s.test/path' }, /bare origin/);
  bad({ HASH_SECRET: 'short' }, /HASH_SECRET must be at least 32/);
  bad({ CODE_LENGTH: '3' }, /must be >= 4/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
});

test('Config: PERMANENT_CACHE_SEC defaults to 5 minutes and accepts 0', () => {
  assert.equal(Config.fromEnv(testEnv()).permanentCacheSec, 300);
  assert.equal(Config.fromEnv(testEnv({ PERMANENT_CACHE_SEC: '0' })).permanentCacheSec, 0);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});

test('Config: BLOCKED_HOSTS entries are host names in any spelling', () => {
  assert.deepEqual(Config.fromEnv(testEnv({ BLOCKED_HOSTS: 'EVIL.example., bücher.example, 10.0.0.1, [::1], evil.example' })).blockedHosts, ['evil.example', 'xn--bcher-kva.example', '10.0.0.1', '[::1]']);
  for (const entry of ['https://evil.example', 'evil.example/x', 'evil.example:80', '*.evil.example', '.evil.example', 'u@evil.example']) assert.throws(() => Config.fromEnv(testEnv({ BLOCKED_HOSTS: entry })), ConfigError, entry);
  assert.equal(Config.fromEnv(testEnv({ PUBLIC_BASE_URL: 'https://S.test.' })).publicHost, 's.test');
});
