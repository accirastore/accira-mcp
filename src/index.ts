#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, loadConfig } from './config.js';
import { createAcciraServer } from './server.js';

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    // stderr only: stdout belongs to the MCP protocol. The key is never printed.
    process.stderr.write(`accira-mcp: ${(e as ConfigError).message}\n`);
    process.exit(1);
  }
  const server = createAcciraServer(cfg);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`accira-mcp ready (${cfg.baseUrl}, lang ${cfg.lang})\n`);
}

main().catch((e) => {
  process.stderr.write(`accira-mcp: fatal error: ${(e as Error).message}\n`);
  process.exit(1);
});
