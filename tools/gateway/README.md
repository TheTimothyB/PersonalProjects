# gateway

**Status: planning only, no code yet.** These are the design notes to pick up from.

A personal MCP gateway: one endpoint (one URL, one login) in front of many small MCP servers. Claude Code, Claude desktop, claude.ai and the Claude phone app all connect to the gateway, and it routes each tool call to the right server. This is the same idea as a work proxy that hosts many MCP connections for many clients, scaled down to one user.

```
Claude (Code / desktop / claude.ai / phone)
              |  one URL, one login (OAuth)
              v
      +------------------+
      |     gateway      |  auth, tool-name prefixes, call logging
      +------------------+
        |         |          |
   gmail-mcp    texts     future tools
  (N accounts)  (own app)  (one folder each)
```

## Goals

1. Several Gmail accounts. Already built as [`tools/gmail-mcp`](../gmail-mcp/) (stdio, read-only).
2. Browse and search my Android texts, through an app I build.
3. Flexible: adding a tool later means writing one small server and adding one line to the gateway.

## Design rules

- **Each capability is its own small MCP server.** The gateway only mounts them, under a prefix (`gmail_search`, `texts_search`, ...).
- **Pick the account by argument** (`account` plus a `list_accounts` tool), not with a tool set per account, so the tool list stays small. gmail-mcp already works this way.
- **The texts app owns the data.** Ingest, database and REST API come first. The MCP server is a thin wrapper over that API, not the app itself.
- **Read-only first.** Any sending is draft-only to start. Email and text content is untrusted and can carry prompt injection.
- **The gateway logs every tool call.**

## Stack (decide at build time)

- **TypeScript with `@modelcontextprotocol/sdk`.** gmail-mcp already uses it, so the gateway can import its tools directly or spawn it over stdio and proxy it.
- **Alternative: Python with FastMCP.** It has built-in `mount(server, prefix=...)` composition and remote-server proxying. That means less gateway code, but a second language in the repo.

## Texts on Android

- **Catch:** RCS messages (chat-style Google Messages) are not in Android's SMS store, so other apps can't read them directly. Capturing only SMS silently misses many conversations.
- **Phase 1 (off the shelf):** use an open-source SMS gateway app (for example *SMS Gateway for Android*) that sends a webhook to the server for each incoming SMS. Backfill history once from a *SMS Backup & Restore* export.
- **Phase 2 (own app):** a small Kotlin app that:
  - receives SMS and MMS,
  - captures incoming RCS through a notification listener on Google Messages,
  - polls the SMS store regularly to catch anything missed,
  - keeps a retry queue for when the phone is offline,
  - posts to the server with a token.
- **Known gap:** RCS messages I *send* never appear in notifications. Decide later whether periodic exports are enough.

## Hosting (long term)

A small VPS (Hetzner, DigitalOcean or similar) running Docker Compose:

```
caddy       HTTPS on my domain (free certificates)
gateway     the one MCP URL, OAuth in front
texts-api   receives messages from the phone, serves the app
postgres    texts, contacts, tool-call logs
backups     nightly copy to cheap object storage
```

- **Secrets:** in `.env` on the server, never in this public repo.
- **Monitoring:** a free uptime monitor (Healthchecks.io or Uptime Kuma). It should also alert when the phone stops sending messages.
- **Claude connection:** once the gateway is remote with OAuth, add it as a custom connector in claude.ai so the phone app can use it.
- **Cheaper option:** a home PC behind Tailscale Funnel or Cloudflare Tunnel. It costs nothing, but it's down whenever that PC is off.

## Estimated cost

| Item | Cost |
| --- | --- |
| VPS (2 vCPU / 4 GB) | ~$4-7/mo |
| Domain | ~$10-15/yr |
| Backup storage | < $1/mo |
| Gmail API, Caddy, Postgres, SDKs, monitoring | $0 |
| Claude custom connectors | included in the paid Claude plan |
| **Total** | **~$6-9/mo** |

The servers add no AI usage cost unless the gateway itself starts calling an LLM, for example to summarize texts.

## Build order

1. **Local:** build the gateway, mount gmail-mcp, and test it in Claude Code.
2. **Texts:** Postgres, a webhook endpoint, the SMS gateway app, and the backfill import, then a texts MCP server over the API.
3. **Remote:** VPS, Caddy, OAuth, then add the claude.ai custom connector.
4. **Own Android app** for RCS, plus a web UI for browsing texts.
5. **New tools** as they come up: one folder and one mount line each.
