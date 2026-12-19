// Short-lived confirmation tokens. quote_order issues one; place_order accepts
// only a valid, unexpired token and re-checks the price before buying. The
// token is an HMAC of the quoted parameters under a random per-process secret,
// so it cannot be forged, edited or carried over to another process. It stops
// typos and stale prices; it does not make the agent ask a human (the human's
// consent is the API key and its limits, enforced by the server).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface QuotedParams {
  kind: 'product' | 'market';
  /** product_id (slug or uuid as quoted) or market item uuid */
  id: string;
  quantity: number;
  unit_price_cents: number;
  total_cents: number;
}

export class TokenError extends Error {
  constructor(
    public readonly reason: 'malformed' | 'tampered' | 'expired' | 'used',
    message: string,
  ) {
    super(message);
  }
}

const b64 = (b: Buffer) => b.toString('base64url');

export class QuoteSigner {
  private readonly secret: Buffer;
  /** token id -> idempotency key it was spent with */
  private readonly spent = new Map<string, string>();

  constructor(
    private readonly ttlMs = 120_000,
    private readonly now: () => number = Date.now,
    secret?: Buffer,
  ) {
    this.secret = secret ?? randomBytes(32);
  }

  get ttlSeconds(): number {
    return Math.round(this.ttlMs / 1000);
  }

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.secret).update(payload, 'utf8').digest();
  }

  issue(p: QuotedParams): { token: string; expiresAt: number } {
    const expiresAt = this.now() + this.ttlMs;
    const payload = b64(Buffer.from(JSON.stringify({ p, exp: expiresAt, n: randomBytes(6).toString('hex') }), 'utf8'));
    return { token: `${payload}.${b64(this.mac(payload))}`, expiresAt };
  }

  /** Verify signature and expiry; does not consume the token. */
  verify(token: string): { params: QuotedParams; id: string; expiresAt: number } {
    const [payload, sig, extra] = String(token ?? '').trim().split('.');
    if (!payload || !sig || extra !== undefined) throw new TokenError('malformed', 'Confirmation token is malformed. Call quote_order again.');
    const expected = this.mac(payload);
    let given: Buffer;
    try {
      given = Buffer.from(sig, 'base64url');
    } catch {
      throw new TokenError('malformed', 'Confirmation token is malformed. Call quote_order again.');
    }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new TokenError('tampered', 'Confirmation token is not valid (it was not issued by quote_order in this session, or was edited). Call quote_order again.');
    }
    let body: { p: QuotedParams; exp: number; n: string };
    try {
      body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new TokenError('malformed', 'Confirmation token is malformed. Call quote_order again.');
    }
    if (this.now() > body.exp) {
      throw new TokenError('expired', `Confirmation token expired (valid for ${this.ttlSeconds} seconds). Call quote_order again to get a fresh price.`);
    }
    return { params: body.p, id: `${body.n}:${sig.slice(0, 12)}`, expiresAt: body.exp };
  }

  /** Mark a token as spent with an idempotency key. The same key may repeat (safe replay); another key may not. */
  claim(id: string, idempotencyKey: string): void {
    const prev = this.spent.get(id);
    if (prev !== undefined && prev !== idempotencyKey) {
      throw new TokenError('used', 'This confirmation token was already used for a purchase with another idempotency_key. Call quote_order again if you really want to buy again.');
    }
    this.spent.set(id, idempotencyKey);
    if (this.spent.size > 500) this.spent.delete(this.spent.keys().next().value as string);
  }
}
