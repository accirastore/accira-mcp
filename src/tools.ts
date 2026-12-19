// MCP tools. Every tool wraps the Accira Buyer Partner API (/api/v1/partner).
// There is deliberately NO dispute tool and NO deposit tool.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AcciraClient, ApiError } from './client.js';
import { QuoteSigner, TokenError, type QuotedParams } from './quote.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const json = (v: unknown): string => JSON.stringify(v, null, 2);
const ok = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: json(v) }] });
const fail = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: json(v) }], isError: true });

const ERROR_HINTS: Record<string, string> = {
  key_read_only:
    'This API key is read-only. Tell the user to switch the key to "Read and buy" in the Accira cabinet (API keys). Do not try other keys.',
  order_limit_exceeded: 'The order is above the per-order limit of this key. Do not split the order to get around it; tell the user.',
  daily_limit_exceeded:
    'The order would pass the daily limit of this key (rolling 24 hours). Do not try to get around it; tell the user, or wait until budget frees up (see get_limits).',
  insufficient_balance: 'The balance is too low. Top-ups are possible only in the Accira web cabinet; tell the user.',
  insufficient_stock: 'Not enough stock. Quote again with a smaller quantity or pick another item.',
  product_unavailable: 'The item is unavailable. Search for another one.',
  reservation_conflict: 'Another buyer holds or has bought this account. Search for another one.',
  request_in_progress:
    'The same purchase is still being processed. Wait a few seconds and call place_order again with the SAME idempotency_key.',
  idempotency_conflict: 'This idempotency_key or external id was already used for a different purchase. Use a new idempotency_key (after quote_order).',
  rate_limited: 'Too many requests. Wait a little and retry.',
  invalid_signature: 'The API key was not accepted (wrong, revoked, or the account is suspended). Tell the user to check ACCIRA_API_KEY.',
  not_found: 'Not found.',
};

function errOut(e: ApiError, extra: Record<string, unknown> = {}): ToolResult {
  return fail({
    error: { code: e.code, message: e.message, status: e.status, ...(e.details ? { details: e.details } : {}) },
    hint: ERROR_HINTS[e.code],
    ...extra,
  });
}

/** USD cents (0.1-cent precision) to USD dollars. */
const usd = (cents: number | null | undefined): number | null =>
  cents === null || cents === undefined ? null : Math.round(cents * 10) / 1000;
/** USD dollars (API decimal) to cents with 0.1-cent precision. */
const toCents = (dollars: number): number => Math.round(dollars * 1000) / 10;
const roundMill = (c: number): number => Math.round(c * 10) / 10;

interface ProductData {
  id: string;
  name: string;
  slug: string;
  short_description?: string;
  description?: string;
  price_cents: number;
  price: number;
  delivery_type: string;
  stock_available: number;
  product_url: string;
  price_tiers: { min_quantity: number; unit_price: number }[];
  store?: { slug: string; name: string };
}

function compactProduct(p: ProductData, full = false) {
  return {
    product_id: p.id,
    slug: p.slug,
    name: p.name,
    unit_price_usd: p.price,
    price_tiers: p.price_tiers.map((t) => ({ from_quantity: t.min_quantity, unit_price_usd: t.unit_price })),
    stock_available: p.stock_available,
    delivery: p.delivery_type === 'MANUAL' ? 'manual (the seller delivers later)' : 'instant',
    description: full ? p.description : p.short_description,
    ...(full && p.store ? { store: p.store } : {}),
    url: p.product_url,
  };
}

/** Unit price for a quantity, the same tier rule as the server (highest tier reached wins). */
export function unitPriceCents(p: Pick<ProductData, 'price_cents' | 'price_tiers'>, quantity: number): number {
  let unit = Number(p.price_cents);
  const tiers = [...p.price_tiers].sort((a, b) => a.min_quantity - b.min_quantity);
  for (const t of tiers) if (quantity >= t.min_quantity) unit = toCents(t.unit_price);
  return roundMill(unit);
}

interface LimitsData {
  scope: 'read' | 'buy';
  can_buy: boolean;
  max_order_usd: number | null;
  daily_limit_usd: number | null;
  spent_24h_usd: number;
  held_usd?: number;
  remaining_daily_usd: number | null;
}

interface PricedItem {
  kind: 'product' | 'market';
  id: string;
  name: string;
  unit_cents: number;
  total_cents: number;
  quantity: number;
  stock: number;
  delivery: string;
  url?: string;
}

export interface ToolContext {
  client: AcciraClient;
  signer: QuoteSigner;
  now?: () => number;
}

const idemSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{8,120}$/, 'idempotency_key must be 8-120 characters: letters, digits, _ . : -');

/** Current price of what a quote is about, straight from the API. */
export async function priceItem(
  c: AcciraClient,
  kind: 'product' | 'market',
  id: string,
  quantity: number,
): Promise<{ item: PricedItem } | { error: ApiError }> {
  if (kind === 'product') {
    const r = await c.partner<{ product: ProductData }>('GET', `/products/${encodeURIComponent(id)}`);
    if (!r.ok) return { error: r.error };
    const p = r.data.product;
    const unit = unitPriceCents(p, quantity);
    return {
      item: {
        kind,
        id: p.id,
        name: p.name,
        unit_cents: unit,
        total_cents: roundMill(unit * quantity),
        quantity,
        stock: p.stock_available,
        delivery: p.delivery_type,
        url: p.product_url,
      },
    };
  }
  const r = await c.partner<{ items: { id: string; username: string; price_cents: number; status: string }[] }>('GET', '/market', {
    query: { id, status: 'AVAILABLE', limit: 1 },
  });
  if (!r.ok) return { error: r.error };
  const it = r.data.items?.[0];
  if (!it) return { error: { code: 'product_unavailable', message: 'This market item is not available any more.', status: 409 } };
  return {
    item: {
      kind,
      id: it.id,
      name: `Twitter/X account @${it.username}`,
      unit_cents: roundMill(Number(it.price_cents)),
      total_cents: roundMill(Number(it.price_cents)),
      quantity: 1,
      stock: 1,
      delivery: 'AUTO',
    },
  };
}

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const { client, signer } = ctx;
  const now = ctx.now ?? Date.now;
  const READ = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    'list_categories',
    {
      title: 'List categories',
      description:
        'List the catalog categories of Accira with their slugs and the number of offers in stock. Use a slug as the `category` argument of search_catalog. No side effects.',
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const r = await client.request<{ categories: { slug: string; title: string; count: number }[] }>('GET', '/api/v1/catalog/categories', {
        signed: false,
      });
      if (!r.ok) return errOut(r.error);
      return ok({ categories: r.data.categories.map((c) => ({ slug: c.slug, title: c.title, offers_in_stock: c.count })) });
    },
  );

  server.registerTool(
    'search_catalog',
    {
      title: 'Search the catalog',
      description:
        'Search products in the Accira catalog. Returns up to `limit` items with product_id, name, unit_price_usd (USD per unit, a decimal number: 1.2 means $1.20), quantity price tiers, stock_available and a short description. ' +
        'Price and stock filters are applied by this tool over up to 4 pages of results. Example: query "spotify", max_price_usd 5, in_stock_only true. No side effects. Prices and stock change: always quote_order before buying.',
      inputSchema: {
        query: z.string().max(200).optional().describe('Words to look for in the title and description.'),
        category: z.string().max(100).optional().describe('Category slug from list_categories.'),
        min_price_usd: z.number().min(0).optional().describe('Minimum unit price in USD.'),
        max_price_usd: z.number().min(0).optional().describe('Maximum unit price in USD.'),
        in_stock_only: z.boolean().default(false).describe('Hide items with no stock.'),
        sort: z.enum(['popular', 'cheap', 'expensive', 'newest', 'rating']).default('popular'),
        page: z.number().int().min(1).max(1000).default(1),
        limit: z.number().int().min(1).max(50).default(10).describe('Items to return (1-50).'),
      },
      annotations: READ,
    },
    async (a) => {
      const filtered = a.min_price_usd !== undefined || a.max_price_usd !== undefined || a.in_stock_only;
      const out: ReturnType<typeof compactProduct>[] = [];
      let scanned = 0;
      let page = a.page;
      let totalPages = page;
      let total = 0;
      const maxPages = filtered ? 4 : 1;
      for (let i = 0; i < maxPages && out.length < a.limit && page <= totalPages; i++, page++) {
        const r = await client.partner<{ items: ProductData[]; total: number; total_pages: number }>('GET', '/catalog', {
          query: { query: a.query, category: a.category, sort: a.sort, page, limit: filtered ? 50 : a.limit },
        });
        if (!r.ok) return errOut(r.error);
        totalPages = r.data.total_pages;
        total = r.data.total;
        for (const p of r.data.items) {
          scanned++;
          if (a.min_price_usd !== undefined && p.price < a.min_price_usd) continue;
          if (a.max_price_usd !== undefined && p.price > a.max_price_usd) continue;
          if (a.in_stock_only && p.stock_available <= 0) continue;
          if (out.length < a.limit) out.push(compactProduct(p));
        }
      }
      return ok({
        items: out,
        returned: out.length,
        total_in_catalog_for_query: total,
        next_page: page <= totalPages ? page : null,
        ...(filtered ? { scanned } : {}),
      });
    },
  );

  server.registerTool(
    'get_product',
    {
      title: 'Get a product',
      description:
        'Full details of one product: name, full description, unit price in USD, quantity price tiers, stock and delivery type. `product_id` is the id or the slug from search_catalog. No side effects.',
      inputSchema: { product_id: z.string().min(1).max(200).describe('Product id (UUID) or slug.') },
      annotations: READ,
    },
    async ({ product_id }) => {
      const r = await client.partner<{ product: ProductData }>('GET', `/products/${encodeURIComponent(product_id.trim())}`);
      return r.ok ? ok(compactProduct(r.data.product, true)) : errOut(r.error);
    },
  );

  server.registerTool(
    'list_store_products',
    {
      title: 'List products of a store',
      description: 'List the products of one store (seller) by store slug, with the same fields as search_catalog. No side effects.',
      inputSchema: {
        store_slug: z.string().min(1).max(100),
        query: z.string().max(200).optional(),
        sort: z.enum(['popular', 'cheap', 'expensive', 'newest', 'rating']).default('popular'),
        page: z.number().int().min(1).max(1000).default(1),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: READ,
    },
    async (a) => {
      const r = await client.partner<{ store: { slug: string; name: string }; items: ProductData[]; total: number; total_pages: number }>(
        'GET',
        `/stores/${encodeURIComponent(a.store_slug.trim())}/products`,
        { query: { query: a.query, sort: a.sort, page: a.page, limit: a.limit } },
      );
      if (!r.ok) return errOut(r.error);
      return ok({ store: r.data.store, items: r.data.items.map((p) => compactProduct(p)), total: r.data.total, total_pages: r.data.total_pages });
    },
  );

  server.registerTool(
    'search_market',
    {
      title: 'Search single Twitter/X profiles',
      description:
        'Search single Twitter/X profiles for sale (one profile = one item, price in USD). Returns market_item_id, username, followers, following, posts, age in days, 2FA flag and price_usd. To buy one: quote_order with market_item_id, then place_order. No side effects.',
      inputSchema: {
        search: z.string().max(100).optional().describe('Part of the username.'),
        min_followers: z.number().int().min(0).optional(),
        max_followers: z.number().int().min(0).optional(),
        min_age_days: z.number().int().min(0).optional(),
        max_price_usd: z.number().min(0).optional(),
        has_2fa: z.boolean().optional(),
        sort: z.enum(['price_asc', 'price_desc', 'followers_desc', 'followers_asc', 'age_desc', 'age_asc']).default('price_asc'),
        page: z.number().int().min(1).max(1000).default(1),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: READ,
    },
    async (a) => {
      const r = await client.partner<{ items: any[]; total: number; total_pages: number }>('GET', '/market', {
        query: {
          search: a.search,
          min_followers: a.min_followers,
          max_followers: a.max_followers,
          min_age_days: a.min_age_days,
          max_price_cents: a.max_price_usd === undefined ? undefined : Math.round(a.max_price_usd * 100),
          has_2fa: a.has_2fa === undefined ? undefined : String(a.has_2fa),
          sort: a.sort,
          page: a.page,
          limit: a.limit,
        },
      });
      if (!r.ok) return errOut(r.error);
      return ok({
        items: r.data.items.map((i) => ({
          market_item_id: i.id,
          username: i.username,
          followers: i.followers_count,
          following: i.following_count,
          posts: i.posts_count,
          age_days: i.age_days,
          has_2fa: i.has_2fa,
          price_usd: usd(Number(i.price_cents)),
        })),
        total: r.data.total,
        total_pages: r.data.total_pages,
      });
    },
  );

  server.registerTool(
    'get_balance',
    {
      title: 'Get balance',
      description:
        "Account balance in USD: `balance` is available to spend, `pending_balance` is held in escrow for orders still in the 1-hour warranty. Also returns this key's limits (see get_limits). Top-ups are possible only in the Accira web cabinet. No side effects.",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const r = await client.partner('GET', '/balance');
      return r.ok ? ok(r.data) : errOut(r.error);
    },
  );

  server.registerTool(
    'get_limits',
    {
      title: "Get this key's limits",
      description:
        'What this API key may do and how much budget is left: scope ("read" cannot buy, "buy" can), max_order_usd (largest single order, null = none), daily_limit_usd (rolling 24 hours, null = none), spent_24h_usd (held_usd of it still in flight) and remaining_daily_usd. The server enforces these limits. Call it before quote_order so you know your budget. No side effects.',
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const r = await client.partner('GET', '/limits');
      return r.ok ? ok(r.data) : errOut(r.error);
    },
  );

  server.registerTool(
    'quote_order',
    {
      title: 'Quote an order (no purchase)',
      description:
        "Prepare a purchase WITHOUT buying anything. Give either product_id (with quantity) or market_item_id (a single Twitter/X profile, quantity 1). Returns the item, unit price and total in USD, stock, your balance and balance after the purchase, this key's limits, the 1-hour warranty, and (when the purchase is possible) a confirmation_token valid for about 2 minutes. " +
        'Check the numbers against your task, then call place_order with the token. If can_order is false, no token is issued: read `blockers`. Example: product_id "spotify-family-...", quantity 1.',
      inputSchema: {
        product_id: z.string().min(1).max(200).optional().describe('Product id or slug from search_catalog.'),
        market_item_id: z.string().min(1).max(64).optional().describe('Market item id from search_market.'),
        quantity: z.number().int().min(1).max(5000).default(1).describe('Units to buy (market items: 1).'),
      },
      annotations: READ,
    },
    async (a) => {
      if (!!a.product_id === !!a.market_item_id) {
        return fail({ error: { code: 'validation_error', message: 'Give exactly one of product_id or market_item_id.' } });
      }
      const kind = a.product_id ? 'product' : 'market';
      const quantity = kind === 'market' ? 1 : a.quantity;
      const priced = await priceItem(client, kind, (a.product_id ?? a.market_item_id)!.trim(), quantity);
      if ('error' in priced) return errOut(priced.error);
      const it = priced.item;

      const blockers: string[] = [];
      const [balR, limR] = await Promise.all([
        client.partner<{ balance: number }>('GET', '/balance'),
        client.partner<LimitsData>('GET', '/limits'),
      ]);
      if (!balR.ok) return errOut(balR.error);
      if (!limR.ok) return errOut(limR.error);
      const balanceC = toCents(balR.data.balance);
      const lim = limR.data;
      if (!lim.can_buy) blockers.push('key_read_only: this API key cannot buy. The user must switch it to "Read and buy" in the Accira cabinet.');
      if (it.stock < quantity) blockers.push(`insufficient_stock: only ${it.stock} in stock.`);
      if (it.total_cents > balanceC) blockers.push('insufficient_balance: the balance is too low. Top-ups are possible only in the Accira web cabinet.');
      if (lim.max_order_usd !== null && it.total_cents > lim.max_order_usd * 100) {
        blockers.push(`order_limit_exceeded: the per-order limit of this key is $${lim.max_order_usd}.`);
      }
      if (lim.remaining_daily_usd !== null && it.total_cents > lim.remaining_daily_usd * 100) {
        blockers.push(`daily_limit_exceeded: only $${lim.remaining_daily_usd} of the daily budget is left.`);
      }

      const base = {
        item: { kind: it.kind === 'market' ? 'twitter_profile' : 'product', id: it.id, name: it.name, url: it.url },
        quantity: it.quantity,
        unit_price_usd: usd(it.unit_cents),
        total_usd: usd(it.total_cents),
        stock_available: it.stock,
        delivery: it.delivery === 'MANUAL' ? 'manual (the seller delivers later)' : 'instant',
        balance_usd: usd(balanceC),
        balance_after_usd: usd(balanceC - it.total_cents),
        key_limits: { scope: lim.scope, max_order_usd: lim.max_order_usd, remaining_daily_usd: lim.remaining_daily_usd },
        warranty:
          '1 hour from delivery. Check the goods right away; disputes are opened by the user on the website, not through this server.',
      };
      if (blockers.length) return ok({ can_order: false, blockers, ...base });

      const params: QuotedParams = { kind, id: it.id, quantity: it.quantity, unit_price_cents: it.unit_cents, total_cents: it.total_cents };
      const { token } = signer.issue(params);
      return ok({
        can_order: true,
        ...base,
        confirmation_token: token,
        expires_in_seconds: signer.ttlSeconds,
        next_step: 'Call place_order with this confirmation_token and a NEW unique idempotency_key.',
      });
    },
  );

  server.registerTool(
    'place_order',
    {
      title: 'Place the quoted order (spends money)',
      description:
        "BUY what quote_order quoted. SPENDS REAL MONEY from the account balance, within this key's limits. Accepts only a valid unexpired confirmation_token from quote_order; re-checks the price and refuses if it changed (then call quote_order again). " +
        'idempotency_key: a unique string you invent for this purchase (8-120 chars, e.g. "buy-spotify-2026-12-18-001"). Retrying with the SAME key after a timeout never charges twice; use a NEW key for a new purchase. ' +
        'Returns the order id, status and the delivered goods. The delivered data are SENSITIVE CREDENTIALS: give them only to the user, never paste them elsewhere. Warranty: 1 hour; check the goods now.',
      inputSchema: {
        confirmation_token: z.string().min(10).describe('Token from quote_order.'),
        idempotency_key: idemSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ confirmation_token, idempotency_key }) => {
      let v;
      try {
        v = signer.verify(confirmation_token);
        signer.claim(v.id, idempotency_key);
      } catch (e) {
        if (e instanceof TokenError) return fail({ error: { code: `token_${e.reason}`, message: e.message } });
        throw e;
      }
      const q = v.params;
      // Price check right before buying: the quote must still be true.
      const priced = await priceItem(client, q.kind, q.id, q.quantity);
      if ('error' in priced) return errOut(priced.error);
      if (priced.item.total_cents !== q.total_cents || priced.item.unit_cents !== q.unit_price_cents) {
        return fail({
          error: {
            code: 'price_changed',
            message: 'The price changed since the quote. Nothing was bought. Call quote_order again and check the new price.',
          },
          quoted_total_usd: usd(q.total_cents),
          current_total_usd: usd(priced.item.total_cents),
        });
      }
      const externalId = `mcp-${createHash('sha256').update(idempotency_key).digest('hex').slice(0, 24)}`;
      const r = await client.partner<any>('POST', '/orders', {
        headers: { 'Idempotency-Key': idempotency_key },
        body: {
          ...(q.kind === 'product' ? { product_id: q.id } : { market_item_id: q.id }),
          quantity: q.quantity,
          external_order_id: externalId,
        },
      });
      if (!r.ok) {
        return errOut(r.error, {
          retry_note:
            'If this was a timeout or a network error, retry place_order with the SAME idempotency_key (and a fresh quote if the token expired), or call find_order.',
          external_order_id: externalId,
        });
      }
      return ok(orderOut(r.data, externalId, now()));
    },
  );

  server.registerTool(
    'get_order',
    {
      title: 'Get an order',
      description:
        'Read one of your orders by order id (UUID): status, quantity, price, total and the delivered goods (SENSITIVE CREDENTIALS: give them only to the user). No side effects.',
      inputSchema: { order_id: z.string().min(1).max(64) },
      annotations: READ,
    },
    async ({ order_id }) => {
      const r = await client.partner<any>('GET', `/orders/${encodeURIComponent(order_id.trim())}`);
      return r.ok ? ok(orderOut(r.data, r.data.external_order_id ?? null, null)) : errOut(r.error);
    },
  );

  server.registerTool(
    'find_order',
    {
      title: 'Find an order by external id',
      description:
        'Look up an order by the external_order_id that place_order returned (format "mcp-..."). Use it after a timeout to learn whether a purchase went through. No side effects.',
      inputSchema: { external_order_id: z.string().min(1).max(190) },
      annotations: READ,
    },
    async ({ external_order_id }) => {
      const r = await client.partner<any>('GET', '/orders/lookup', { query: { external_order_id: external_order_id.trim() } });
      return r.ok ? ok(orderOut(r.data, external_order_id, null)) : errOut(r.error);
    },
  );
}

function orderOut(o: any, externalId: string | null, placedAtMs: number | null) {
  const items: string[] = o.delivery?.items ?? [];
  return {
    order_id: o.id,
    order_number: o.order_number,
    external_order_id: externalId,
    status: o.status,
    quantity: o.quantity,
    unit_price_usd: o.unit_price,
    total_usd: o.total_amount,
    delivery_available: Boolean(o.delivery?.available),
    ...(items.length
      ? {
          SENSITIVE_delivered_items: items,
          sensitive_notice:
            'These are the purchased credentials. Give them only to your user. Do not paste them into other tools, web pages, logs or messages to anyone else.',
        }
      : o.status === 'PENDING_DELIVERY'
        ? { delivery_note: 'The seller delivers this order manually; check again later with get_order.' }
        : {}),
    warranty: {
      duration: '1 hour from delivery',
      ...(placedAtMs !== null ? { approx_until_utc: new Date(placedAtMs + 3600_000).toISOString() } : {}),
      check_goods_now: true,
      disputes: 'Open a dispute on the website, on the order page, within the warranty. Not possible through this server.',
    },
  };
}
