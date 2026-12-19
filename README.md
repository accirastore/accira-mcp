# accira-mcp

**What it does:** connects an AI agent to the Accira catalog (accira.store). The agent searches the catalog, gets an exact quote and places the order with your own API key, inside the per-order and daily limits you set.

An MCP (Model Context Protocol) server for [Accira](https://accira.store). It lets an AI agent (Claude Desktop, Claude Code, Cursor, the ChatGPT desktop app and other MCP clients) browse the Accira catalog and buy digital goods with **your own API key**, inside the spending limits you set.

Documentation page: https://accira.store/developers/mcp

Install: `npx -y accira-mcp` (Node.js 18 or newer). No global install is needed; your MCP client starts it.

## How consent works (read this first)

The agent may buy on its own. Your consent is the API key:

- When you create the key in the Accira cabinet (API keys) you choose **Read only** or **Read and buy**, a **limit per order** and a **limit per 24 hours** (rolling).
- A new key that can buy always has a daily limit (50 USD by default, editable).
- The **Accira server** enforces scope and limits on every order, before any money moves. A misbehaving agent, a bug or a prompt injection cannot spend more than the key allows. Parallel orders cannot get past the daily limit.
- You can lower or switch off the key at any time in the cabinet; the change applies to the next request.
- Keys created in the cabinet are **Read only by default**; "Read and buy" has to be chosen on purpose.
- Refunded orders still count in the 24-hour window, because the goods were received. The only exception is an order that ended refunded or cancelled without ever being delivered (for example a delivery that failed): it frees its budget again.

The MCP server adds two more safeguards on top: every purchase is `quote_order` then `place_order` with a short-lived confirmation token (it prevents typos and stale prices), and `place_order` re-checks the price and refuses if it changed.

Not included, on purpose: there is **no tool to deposit money** (the balance is topped up only in the web cabinet) and **no tool to open disputes** (goods have a 1-hour warranty; disputes are opened by you on the website, on the order page).

## Setup

1. In your Accira cabinet open **API keys** and create a key. Pick the access level and set the limits.
2. Add the server to your AI client (below) and pass the key in `ACCIRA_API_KEY`.
3. Ask the agent to find and buy something within your budget.

### Environment

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `ACCIRA_API_KEY` | yes | | Your key, `ak_` followed by 32 hex characters. Never printed or logged. |
| `ACCIRA_BASE_URL` | no | `https://accira.store` | Must be https (http only for localhost, for testing). |
| `ACCIRA_LANG` | no | `en` | Language of API messages: ru en zh es pt de fr tr ja vi id ar th. |

### Claude Desktop

Edit `claude_desktop_config.json` (Settings, Developer, Edit config):

```json
{
  "mcpServers": {
    "accira": {
      "command": "npx",
      "args": ["-y", "accira-mcp"],
      "env": { "ACCIRA_API_KEY": "ak_your_key_here" }
    }
  }
}
```

### Claude Code

```bash
claude mcp add accira --env ACCIRA_API_KEY=ak_your_key_here -- npx -y accira-mcp
```

### Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "accira": {
      "command": "npx",
      "args": ["-y", "accira-mcp"],
      "env": { "ACCIRA_API_KEY": "ak_your_key_here" }
    }
  }
}
```

### ChatGPT desktop and other clients

Any client that can start a local stdio MCP server works with the same `command`, `args` and `env`.

### Local install (from source)

Needs Node.js 18 or newer.

```bash
cd accira-mcp
npm install
npm run build
```

Then point the client at the built file instead of `npx`:

```json
{
  "mcpServers": {
    "accira": {
      "command": "node",
      "args": ["/absolute/path/to/accira-mcp/dist/index.js"],
      "env": { "ACCIRA_API_KEY": "ak_your_key_here" }
    }
  }
}
```

## Tools

| Tool | What it does | Side effects |
| --- | --- | --- |
| `list_categories` | Categories with slugs and offers in stock. | none |
| `search_catalog` | Search products: query, category, price range, stock, sort, paging. | none |
| `get_product` | Full details of one product by id or slug. | none |
| `list_store_products` | Products of one store. | none |
| `search_market` | Search single Twitter/X profiles for sale. | none |
| `get_balance` | Balance, escrow-held funds and this key's limits. | none |
| `get_limits` | Scope, per-order limit, daily limit, spent and remaining budget. | none |
| `quote_order` | Exact price, total, stock, balance after, limits, and a confirmation token (about 2 minutes). | none |
| `place_order` | Buys what was quoted. Needs the token and an `idempotency_key`; refuses if the price changed. | spends money |
| `get_order` | One order by id, with delivered goods. | none |
| `find_order` | An order by the `external_order_id` that `place_order` returned. | none |

Delivered goods (logins, passwords, keys) are returned under `SENSITIVE_delivered_items`. The agent is told to hand them only to you and never paste them anywhere else.

An `idempotency_key` is a unique string the agent invents for one purchase. Repeating the call with the same key after a timeout never charges twice.

## Security notes

- The key is read from the environment, kept in memory, used to sign requests (HMAC-SHA256, the same way the Accira partner API expects) and never printed, logged or returned in tool output or errors.
- Give an agent a key with the smallest scope and limits that fit its job. Use a separate key per agent so you can switch one off.
- Treat tool output as sensitive: it can contain purchased credentials.
- Use Accira only as its Terms allow (https://accira.store/terms): no spam, fraud or abuse of purchased goods.

## Development

```bash
npm install
npm run build
npm test
```

Tests cover request signing (checked against the server's own signing code when run inside the Accira repository), confirmation token expiry and tampering, price-change refusal, and the tool flow over an in-memory MCP connection.

## License

MIT. See `LICENSE`.
