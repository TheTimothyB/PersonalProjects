import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

export interface Env {
  /** Logins. Owned by the OAuth library. */
  OAUTH_KV: KVNamespace;
  /** The hub's own storage. */
  HUB_KV: KVNamespace;
  /** Added by the OAuth library for the sign-in pages. */
  OAUTH_PROVIDER: OAuthHelpers;

  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** The one Google account allowed to connect. */
  OWNER_EMAIL: string;

  /** Tests only: the address of a fake Google. Leave unset in production. */
  GOOGLE_MOCK?: string;
}

/** Who a token belongs to. Encrypted inside the grant and handed to every MCP request. */
export interface Props {
  email: string;
}

export const SCOPE = 'mcp';

/** Fails closed: with OWNER_EMAIL unset, nobody is the owner. */
export function isOwner(env: Env, email: string | undefined): boolean {
  const owner = env.OWNER_EMAIL?.trim().toLowerCase();
  return !!owner && email?.trim().toLowerCase() === owner;
}
