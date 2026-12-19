// Thin signed HTTP client for the Accira Buyer Partner API. Never logs or
// returns the API key; every error text is scrubbed of it.

import { type Config } from './config.js';
import { signRequest } from './sign.js';

export interface ApiError {
  code: string;
  message: string;
  status: number;
  details?: Record<string, unknown>;
}

export type ApiResult<T = any> = { ok: true; status: number; data: T } | { ok: false; error: ApiError };

export class AcciraClient {
  constructor(
    private readonly cfg: Config,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 30_000,
  ) {}

  private scrub(text: string): string {
    return text.split(this.cfg.apiKey).join('[key]');
  }

  /** Signed request under /api/v1/partner (or any absolute /api/v1 path). */
  async request<T = any>(
    method: 'GET' | 'POST',
    path: string,
    opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; headers?: Record<string, string>; signed?: boolean } = {},
  ): Promise<ApiResult<T>> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    const query = qs.toString();
    const url = new URL(this.cfg.baseUrl + path + (query ? `?${query}` : ''));
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Language': this.cfg.lang,
      'X-Lang': this.cfg.lang,
      'User-Agent': 'accira-mcp/0.1',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    };
    if (opts.signed !== false) {
      // The signed path is the one the server sees: base path (if any) + route.
      Object.assign(headers, signRequest({ apiKey: this.cfg.apiKey, method, path: url.pathname, query, body }));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, { method, headers, body, signal: ctrl.signal, redirect: 'error' });
      const text = await res.text();
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (res.ok && json && json.success !== false) {
        return { ok: true, status: res.status, data: (json.data !== undefined ? json.data : json) as T };
      }
      const err = json?.error ?? {};
      return {
        ok: false,
        error: {
          code: String(err.code ?? `http_${res.status}`),
          message: this.scrub(String(err.message ?? `HTTP ${res.status}`)),
          status: res.status,
          ...(err.details && typeof err.details === 'object' ? { details: err.details } : {}),
        },
      };
    } catch (e) {
      const aborted = (e as { name?: string })?.name === 'AbortError';
      return {
        ok: false,
        error: {
          code: aborted ? 'timeout' : 'network_error',
          message: aborted
            ? 'The request to Accira timed out. If this was a purchase, retry place_order with the SAME idempotency_key: it never charges twice.'
            : this.scrub(`Could not reach Accira: ${(e as Error)?.message ?? 'network error'}`),
          status: 0,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  partner<T = any>(method: 'GET' | 'POST', route: string, opts: Parameters<AcciraClient['request']>[2] = {}) {
    return this.request<T>(method, `/api/v1/partner${route}`, opts);
  }
}
