import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// Where tokens and the OAuth client file live. Override with GMAIL_MCP_DIR.
export const CONFIG_DIR: string =
  process.env.GMAIL_MCP_DIR ??
  (process.platform === 'win32'
    ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'gmail-mcp')
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'gmail-mcp'));

export const TOKENS_PATH = join(CONFIG_DIR, 'tokens.json');
export const CLIENT_PATH = join(CONFIG_DIR, 'client_secret.json');

// Read-only. This is the only scope the server ever requests.
export const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

// Overridable so the server can be tested against a mock.
export const API_BASE = process.env.GMAIL_MCP_API_BASE ?? 'https://gmail.googleapis.com/gmail/v1';
export const TOKEN_URL = process.env.GMAIL_MCP_TOKEN_URL ?? 'https://oauth2.googleapis.com/token';
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

export interface Account {
  email: string;
  refresh_token: string;
}
export type TokenStore = Record<string, Account>;

export function loadTokens(): TokenStore {
  if (!existsSync(TOKENS_PATH)) return {};
  return JSON.parse(readFileSync(TOKENS_PATH, 'utf8')) as TokenStore;
}

export function saveTokens(store: TokenStore): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  // mode 0600 on macOS/Linux; on Windows the file inherits your user profile's ACL.
  writeFileSync(TOKENS_PATH, JSON.stringify(store, null, 2), { mode: 0o600 });
}

export interface OAuthClient {
  client_id: string;
  client_secret: string;
}

export function loadClient(): OAuthClient {
  if (!existsSync(CLIENT_PATH)) {
    throw new Error(
      `Missing ${CLIENT_PATH}. Save the OAuth client JSON you downloaded from Google Cloud there.`,
    );
  }
  const raw = JSON.parse(readFileSync(CLIENT_PATH, 'utf8'));
  const c = raw.installed ?? raw.web;
  if (!c?.client_id || !c?.client_secret) {
    throw new Error('client_secret.json has no client_id/client_secret. Create a "Desktop app" OAuth client.');
  }
  return { client_id: c.client_id, client_secret: c.client_secret };
}
