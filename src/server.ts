import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AcciraClient } from './client.js';
import type { Config } from './config.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import { QuoteSigner } from './quote.js';
import { registerTools } from './tools.js';

export const SERVER_VERSION = '0.1.0';

export function createAcciraServer(
  cfg: Config,
  opts: { fetchImpl?: typeof fetch; signer?: QuoteSigner; now?: () => number } = {},
): McpServer {
  const server = new McpServer({ name: 'accira', version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  registerTools(server, {
    client: new AcciraClient(cfg, opts.fetchImpl),
    signer: opts.signer ?? new QuoteSigner(120_000, opts.now),
    now: opts.now,
  });
  return server;
}

export { SERVER_INSTRUCTIONS } from './instructions.js';
