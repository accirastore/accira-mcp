// Unit tests: request signing (checked against the server's own signing
// functions in the repository), confirmation tokens, config, price tiers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signRequest, canonicalString, bodyHash } from '../src/sign.js';
import { QuoteSigner, TokenError } from '../src/quote.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { unitPriceCents } from '../src/tools.js';

const KEY = 'ak_0123456789abcdef0123456789abcdef';

test('signing matches the server implementation (apiAuth.ts)', async () => {
  // The repository copy of the verifier. Skipped silently when this package is
  // checked out on its own, outside the Accira repository.
  let server: typeof import('../../../server/src/lib/apiAuth.js');
  // The server module opens its database lazily: point it at a throwaway directory.
  process.env.DATA_DIR ??= mkdtempSync(join(tmpdir(), 'accira-mcp-test-'));
  try {
    server = await import('../../../server/src/lib/apiAuth.js');
  } catch {
    return;
  }
  for (const [method, path, query, body] of [
    ['GET', '/api/v1/partner/catalog', 'query=spotify&page=1', undefined],
    ['GET', '/api/v1/partner/balance', '', undefined],
    ['POST', '/api/v1/partner/orders', '', JSON.stringify({ product_id: 'x', quantity: 2, external_order_id: 'mcp-1' })],
  ] as const) {
    const h = signRequest({ apiKey: KEY, method, path, query, body, now: 1_800_000_000_000, nonce: 'abcdef0123456789' });
    const canonical = server.canonicalString({
      method,
      path,
      query,
      timestamp: '1800000000',
      nonce: 'abcdef0123456789',
      bodyHash: server.bodyHashFor(method, body === undefined ? undefined : Buffer.from(body, 'utf8')),
    });
    assert.equal(h['X-Signature'], server.signPartnerRequest(KEY, canonical), `${method} ${path}`);
    assert.equal(h['X-Timestamp'], '1800000000');
    assert.equal(h['X-API-Key'], KEY);
  }
});

test('canonical string layout and empty body hash for GET', () => {
  assert.equal(bodyHash('GET', undefined), '');
  assert.equal(
    canonicalString({ method: 'get', path: '/p', query: 'a=1', timestamp: '1', nonce: 'n', bodyHash: '' }),
    'GET\n/p\na=1\n1\nn\n',
  );
  // a bodyless POST hashes the empty string
  assert.equal(bodyHash('POST', undefined), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

const params = { kind: 'product' as const, id: 'p1', quantity: 2, unit_price_cents: 120, total_cents: 240 };

test('token: valid, expired, tampered, foreign process, malformed', () => {
  let t = 1_000_000;
  const s = new QuoteSigner(120_000, () => t);
  const { token } = s.issue(params);
  assert.deepEqual(s.verify(token).params, params);
  // tamper with the payload (raise the quantity) but keep the signature
  const [payload, sig] = token.split('.');
  const obj = JSON.parse(Buffer.from(payload, 'base64url').toString());
  obj.p.total_cents = 1;
  const forged = `${Buffer.from(JSON.stringify(obj)).toString('base64url')}.${sig}`;
  assert.throws(() => s.verify(forged), (e: unknown) => e instanceof TokenError && e.reason === 'tampered');
  assert.throws(() => s.verify(`${payload}.AAAA`), (e: unknown) => e instanceof TokenError && e.reason === 'tampered');
  assert.throws(() => s.verify('garbage'), (e: unknown) => e instanceof TokenError && e.reason === 'malformed');
  // another process (another random secret) cannot accept it
  const other = new QuoteSigner(120_000, () => t);
  assert.throws(() => other.verify(token), (e: unknown) => e instanceof TokenError && e.reason === 'tampered');
  // expiry
  t += 119_000;
  assert.doesNotThrow(() => s.verify(token));
  t += 2_000;
  assert.throws(() => s.verify(token), (e: unknown) => e instanceof TokenError && e.reason === 'expired');
});

test('token: one purchase per token, same idempotency key may repeat', () => {
  const s = new QuoteSigner();
  const v = s.verify(s.issue(params).token);
  s.claim(v.id, 'key-one-12345');
  s.claim(v.id, 'key-one-12345');
  assert.throws(() => s.claim(v.id, 'key-two-12345'), (e: unknown) => e instanceof TokenError && e.reason === 'used');
});

test('config: key required and validated, url rules, language fallback', () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ ACCIRA_API_KEY: 'nope' }), ConfigError);
  assert.throws(() => loadConfig({ ACCIRA_API_KEY: KEY, ACCIRA_BASE_URL: 'http://accira.store' }), ConfigError);
  const c = loadConfig({ ACCIRA_API_KEY: KEY });
  assert.equal(c.baseUrl, 'https://accira.store');
  assert.equal(c.lang, 'en');
  assert.equal(loadConfig({ ACCIRA_API_KEY: KEY, ACCIRA_BASE_URL: 'http://127.0.0.1:4100/', ACCIRA_LANG: 'DE' }).lang, 'de');
  assert.equal(loadConfig({ ACCIRA_API_KEY: KEY, ACCIRA_LANG: 'xx' }).lang, 'en');
  try {
    loadConfig({ ACCIRA_API_KEY: 'ak_bad' });
  } catch (e) {
    assert.ok(!String((e as Error).message).includes('ak_bad'), 'error text never echoes the key');
  }
});

test('tier price rule: highest reached tier wins, 0.1-cent precision', () => {
  const p = {
    price_cents: 120,
    price_tiers: [
      { min_quantity: 10, unit_price: 1.0 },
      { min_quantity: 100, unit_price: 0.85 },
    ],
  };
  assert.equal(unitPriceCents(p, 1), 120);
  assert.equal(unitPriceCents(p, 10), 100);
  assert.equal(unitPriceCents(p, 99), 100);
  assert.equal(unitPriceCents(p, 100), 85);
});
