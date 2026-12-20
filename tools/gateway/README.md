# gateway

A personal MCP hub: one URL and one login in front of all my tools. Claude (desktop, claude.ai, phone, Claude Code) connects to it once as a custom connector, and every module added later shows up there.

**Status:** live at `https://hub.turtletaps.com` and connected to Claude, with several Gmail accounts behind one login. Texts are next.

```
Claude (desktop / claude.ai / phone / Code)
              |  one URL, one login (OAuth)
              v
   gateway (one Cloudflare Worker)
   sign-in, tool-name prefixes, call logging
        |          |            |
       hub       gmail        texts ...
     (built)    (built)      (planned)
```

## How it works

- **Login:** Claude opens the hub's consent page, then Google sign-in. Only the account in `OWNER_EMAIL` gets through, and that is checked again on every request.
- **Who can connect:** only Claude's own callback addresses, or an app on this computer (Claude Code). Anything else is refused.
- **Logging:** tool name, success and duration for each call. Never arguments or results, which can hold private data.
- **Gmail accounts:** added and removed at `https://hub.turtletaps.com/accounts`, after signing in as the owner. Access is read-only (`gmail.readonly`). Addresses and tokens are stored encrypted, with a key derived from `GOOGLE_CLIENT_SECRET`, so replacing that secret means adding the accounts again.
- **Stateless:** every request stands alone, so there are no sessions to lose.

## Gmail tools

| Tool | What it does |
| --- | --- |
| `gmail_list_accounts` | The connected accounts |
| `gmail_search` | Gmail search across all accounts or one, merged newest first |
| `gmail_get_message` | One email as text, up to 20,000 characters, with attachment names |
| `gmail_get_thread` | The newest 20 messages of a conversation, up to 5,000 characters each |

## Free plan limits

Per call, Cloudflare's free plan allows 50 outgoing requests and about 10 ms of processing. So Gmail messages are fetched in one batch request per account, and email bodies are cut to a limit. Keep both in mind when adding a module.

## Adding a module

1. Write `src/modules/<name>.ts` exporting a `HubModule` (copy `hub.ts`).
2. Add it to the list in `src/modules/index.ts`.

Its tools appear as `<name>_<tool>`. Rules:

- Pick an account by argument plus a `list_accounts` tool, not with a tool set per account, so the tool list stays short.
- Read-only first. Anything that sends starts as draft-only.
- Email and text content is untrusted and can carry prompt injection. Say so in the tool's output.
- Don't add what Claude already has a good connector for.

## Develop

```
npm install
npm run typecheck
npm test          # runs the real Worker against a fake Google; ends with ALL PASSED
```

## Deploy

1. `npx wrangler login`
2. `npm run deploy`. The first run creates the KV storage. Until the secrets below are set, nobody can sign in.
3. In Google Cloud, create an OAuth client of type **Web application** with the redirect URI `https://hub.turtletaps.com/callback`.
4. Set the secrets. Each command prompts for the value:
   ```
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put OWNER_EMAIL
   ```
5. In Claude, add a custom connector with the URL `https://hub.turtletaps.com/mcp`, then ask it to call `hub_status`.

The address is set by `routes` in `wrangler.jsonc`. Changing it means updating the redirect URI and reconnecting.

## Build order

1. **Hub:** login and a test tool. Done.
2. **Gmail:** search, reading and an accounts page. Done. Once it has proved itself, retire [`gmail-mcp`](../gmail-mcp/) and its Desktop client in Google Cloud.
3. **Texts:** a webhook, a D1 database and a search tool, then an Android app.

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
