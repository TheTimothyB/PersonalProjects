# gmail-mcp

Read-only MCP server that lets Claude search and read several Gmail accounts at once. Runs locally over stdio. Requests only the `gmail.readonly` scope, so it cannot send, delete, or change mail.

Tools: `list_accounts`, `search` (one account or all, merged newest first), `get_message`, `get_thread`.

## Setup (Windows, PowerShell)

Needs Node 20 or newer (`node -v`). If missing, install the LTS from nodejs.org.

1. The code lives at `C:\Git\PersonalProjects\tools\gmail-mcp`.
2. Install and build:
   ```
   cd C:\Git\PersonalProjects\tools\gmail-mcp
   npm install
   npm run build
   node test\mock-test.mjs
   ```
   The last command runs the server against a fake Gmail and should end with `ALL PASSED`.
3. Do the Google Cloud setup (project, Gmail API, consent screen published to "In production", `gmail.readonly` scope, OAuth client of type "Desktop app"). Save the downloaded JSON as:
   ```
   %APPDATA%\gmail-mcp\client_secret.json
   ```
   (create the `gmail-mcp` folder under `%APPDATA%` if it does not exist)
4. Authorize each account once. A browser opens; sign in, click through "Google hasn't verified this app" (Advanced, then continue), approve read access:
   ```
   node dist\auth.js add personal
   node dist\auth.js add work
   node dist\auth.js add other
   node dist\auth.js list
   ```
   Labels are yours to choose. Tokens are saved in `%APPDATA%\gmail-mcp\tokens.json`.
5. Add the server to Claude desktop: Settings, Developer, Edit Config, then add:
   ```json
   {
     "mcpServers": {
       "gmail": {
         "command": "node",
         "args": ["C:\\Git\\PersonalProjects\\tools\\gmail-mcp\\dist\\server.js"]
       }
     }
   }
   ```
   If Claude cannot find `node`, use the full path, for example `C:\\Program Files\\nodejs\\node.exe`. Quit Claude fully (system tray too) and reopen it.
6. Try: "List my Gmail accounts", then "Search all accounts for unread mail from the last 2 days".

## Maintenance

- Re-authorize an account: `node dist\auth.js add <label>` (same label overwrites).
- Remove an account: `node dist\auth.js remove <label>`, then revoke at myaccount.google.com/permissions.
- If an account stops working, the search result names it and says to re-run `add`.
- Results are capped: 15 per account per search (max 50), message bodies cut at 20,000 characters, 20 messages per thread. Attachments are listed, never downloaded.
- Email content is untrusted. The tools say so in their output, but keep the daily task's prompt narrow and don't give it web, messaging, or sending tools alongside Gmail.
