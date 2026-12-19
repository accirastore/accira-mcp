// Request signing for the Accira Buyer Partner API.
//
// Canonical string (joined with "\n"):
//   METHOD \n PATH \n QUERY \n TIMESTAMP \n NONCE \n BODY_HASH
// PATH includes the /api/v1 prefix exactly as sent, QUERY is the raw query
// string without "?", BODY_HASH is the lowercase hex sha256 of the raw body
// bytes ("" for GET/HEAD). The signature is the lowercase hex HMAC-SHA256 of the
// canonical string keyed with the plaintext API key.

import { createHash, createHmac, randomBytes } from 'node:crypto';

export interface SignedHeaders {
  'X-API-Key': string;
  'X-Timestamp': string;
  'X-Nonce': string;
  'X-Signature': string;
}

export function canonicalString(p: {
  method: string;
  path: string;
  query: string;
  timestamp: string;
  nonce: string;
  bodyHash: string;
}): string {
  return [p.method.toUpperCase(), p.path, p.query, p.timestamp, p.nonce, p.bodyHash].join('\n');
}

export function bodyHash(method: string, body: string | undefined): string {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD') return '';
  return createHash('sha256').update(body ?? '', 'utf8').digest('hex');
}

export function signRequest(opts: {
  apiKey: string;
  method: string;
  path: string;
  query: string;
  body?: string;
  now?: number;
  nonce?: string;
}): SignedHeaders {
  const timestamp = String(Math.floor((opts.now ?? Date.now()) / 1000));
  const nonce = opts.nonce ?? randomBytes(8).toString('hex');
  const canonical = canonicalString({
    method: opts.method,
    path: opts.path,
    query: opts.query,
    timestamp,
    nonce,
    bodyHash: bodyHash(opts.method, opts.body),
  });
  return {
    'X-API-Key': opts.apiKey,
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Signature': createHmac('sha256', opts.apiKey).update(canonical, 'utf8').digest('hex'),
  };
}
