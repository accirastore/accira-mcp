// Tool-level tests over an in-memory MCP connection with a fake Accira API:
// quote/confirm flow, price-change refusal, expiry, read-only key, no dispute
// or deposit tool, key never leaks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAcciraServer, SERVER_INSTRUCTIONS } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const KEY = 'ak_0123456789abcdef0123456789abcdef';
const cfg = loadConfig({ ACCIRA_API_KEY: KEY });

interface Fake {
  price: number;
  scope: 'read' | 'buy';
  maxOrder: number | null;
  remainingDaily: number | null;
  balance: number;
  orders: { path: string; idem: string | null; body: any }[];
  seenHeaders: Headers[];
}

function fakeApi(f: Fake): typeof fetch {
  return (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    f.seenHeaders.push(headers);
    const send = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const p = url.pathname;
    if (p.startsWith('/api/v1/partner/products/')) {
      return send(200, {
        success: true,
        data: {
          product: {
            id: 'p-1', name: 'Test item', slug: 'test-item', description: 'd', short_description: 'sd', price_cents: f.price, price: f.price / 100,
            delivery_type: 'AUTO', stock_available: 5, product_url: 'https://accira.store/product/test-item', price_tiers: [], store: { slug: 's', name: 'S' },
          },
        },
      });
    }
    if (p === '/api/v1/partner/balance') return send(200, { success: true, data: { balance: f.balance, pending_balance: 0, currency: 'USD' } });
    if (p === '/api/v1/partner/limits') {
      return send(200, {
        success: true,
        data: {
          scope: f.scope, can_buy: f.scope === 'buy', max_order_usd: f.maxOrder, daily_limit_usd: 50,
          spent_24h_usd: 0, remaining_daily_usd: f.remainingDaily,
        },
      });
    }
    if (p === '/api/v1/partner/orders' && init?.method === 'POST') {
      f.orders.push({ path: p, idem: headers.get('idempotency-key'), body: JSON.parse(String(init.body)) });
      return send(201, {
        success: true,
        data: {
          id: 'o-1', order_number: 'SK-1', status: 'DELIVERED_WARRANTY', quantity: 1, unit_price: f.price / 100, total_amount: f.price / 100,
          delivery: { available: true, items: ['login:secret-pass'] },
        },
      });
    }
    return send(404, { success: false, error: { code: 'not_found', message: 'nope', status: 404 } });
  }) as unknown as typeof fetch;
}

async function connect(f: Fake, now?: () => number) {
  const server = createAcciraServer(cfg, { fetchImpl: fakeApi(f), now });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    return { isError: Boolean(r.isError), json: JSON.parse(text) };
  };
  return { client, call };
}

const fresh = (over: Partial<Fake> = {}): Fake => ({
  price: 120, scope: 'buy', maxOrder: null, remainingDaily: 50, balance: 10, orders: [], seenHeaders: [], ...over,
});

test('tool list: has the shopping tools, never a dispute or deposit tool', async () => {
  const { client } = await connect(fresh());
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ['search_catalog', 'get_product', 'get_balance', 'get_limits', 'quote_order', 'place_order', 'get_order', 'find_order']) {
    assert.ok(names.includes(n), n);
  }
  assert.ok(!names.some((n) => /dispute|deposit|topup|top_up|withdraw/i.test(n)), names.join());
  const instr = client.getInstructions() ?? '';
  assert.equal(instr, SERVER_INSTRUCTIONS);
  assert.match(instr, /without asking the user before each purchase/);
  assert.match(instr, /1-hour|1 hour/);
});

test('quote then place: full flow, idempotency header, sensitive marking', async () => {
  const f = fresh();
  const { call } = await connect(f);
  const q = await call('quote_order', { product_id: 'test-item', quantity: 1 });
  assert.equal(q.json.can_order, true);
  assert.equal(q.json.total_usd, 1.2);
  assert.equal(q.json.balance_after_usd, 8.8);
  assert.ok(q.json.confirmation_token);
  assert.equal(f.orders.length, 0, 'quote has no side effect');
  const o = await call('place_order', { confirmation_token: q.json.confirmation_token, idempotency_key: 'buy-test-item-0001' });
  assert.equal(o.isError, false);
  assert.equal(f.orders.length, 1);
  assert.equal(f.orders[0].idem, 'buy-test-item-0001');
  assert.equal(f.orders[0].body.product_id, 'p-1');
  assert.match(f.orders[0].body.external_order_id, /^mcp-[0-9a-f]{24}$/);
  assert.deepEqual(o.json.SENSITIVE_delivered_items, ['login:secret-pass']);
  assert.match(o.json.sensitive_notice, /only to your user/);
  assert.ok(o.json.warranty.approx_until_utc);
});

test('place_order refuses when the price changed after the quote', async () => {
  const f = fresh();
  const { call } = await connect(f);
  const q = await call('quote_order', { product_id: 'test-item' });
  f.price = 150;
  const o = await call('place_order', { confirmation_token: q.json.confirmation_token, idempotency_key: 'buy-test-item-0002' });
  assert.equal(o.isError, true);
  assert.equal(o.json.error.code, 'price_changed');
  assert.equal(f.orders.length, 0);
});

test('place_order refuses forged, expired and reused tokens', async () => {
  const f = fresh();
  let t = Date.now();
  const { call } = await connect(f, () => t);
  const bad = await call('place_order', { confirmation_token: 'x'.repeat(40), idempotency_key: 'buy-test-item-0003' });
  assert.equal(bad.json.error.code, 'token_malformed');
  const q = await call('quote_order', { product_id: 'test-item' });
  const tampered = q.json.confirmation_token.replace(/.$/, (c: string) => (c === 'A' ? 'B' : 'A'));
  const t2 = await call('place_order', { confirmation_token: tampered, idempotency_key: 'buy-test-item-0004' });
  assert.equal(t2.json.error.code, 'token_tampered');
  // spend it once, then try another idempotency key
  await call('place_order', { confirmation_token: q.json.confirmation_token, idempotency_key: 'buy-test-item-0005' });
  const again = await call('place_order', { confirmation_token: q.json.confirmation_token, idempotency_key: 'buy-test-item-0006' });
  assert.equal(again.json.error.code, 'token_used');
  // expiry
  const q2 = await call('quote_order', { product_id: 'test-item' });
  t += 121_000;
  const late = await call('place_order', { confirmation_token: q2.json.confirmation_token, idempotency_key: 'buy-test-item-0007' });
  assert.equal(late.json.error.code, 'token_expired');
  assert.equal(f.orders.length, 1);
});

test('quote gives no token when the key cannot buy or a limit blocks it', async () => {
  const ro = await connect(fresh({ scope: 'read' }));
  const a = await ro.call('quote_order', { product_id: 'test-item' });
  assert.equal(a.json.can_order, false);
  assert.equal('confirmation_token' in a.json, false);
  assert.match(a.json.blockers.join(' '), /key_read_only/);
  const lim = await connect(fresh({ maxOrder: 1, remainingDaily: 1.1 }));
  const b = await lim.call('quote_order', { product_id: 'test-item' });
  assert.equal(b.json.can_order, false);
  assert.match(b.json.blockers.join(' '), /order_limit_exceeded/);
  assert.match(b.json.blockers.join(' '), /daily_limit_exceeded/);
  const poor = await connect(fresh({ balance: 0.5 }));
  assert.match((await poor.call('quote_order', { product_id: 'test-item' })).json.blockers.join(' '), /insufficient_balance/);
});

test('requests are signed and the key never appears in any tool output', async () => {
  const f = fresh();
  const { call } = await connect(f);
  const outs = [await call('get_balance'), await call('get_limits'), await call('get_product', { product_id: 'test-item' }), await call('quote_order', { product_id: 'test-item' })];
  assert.ok(f.seenHeaders.length >= 4);
  for (const h of f.seenHeaders) {
    assert.match(h.get('x-signature') ?? '', /^[0-9a-f]{64}$/);
    assert.match(h.get('x-nonce') ?? '', /^[0-9a-f]{16}$/);
  }
  assert.ok(!JSON.stringify(outs).includes(KEY));
});
