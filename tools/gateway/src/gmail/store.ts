import type { Env } from '../env';
import { seal, unseal } from '../seal';

export interface Account {
  email: string;
  refreshToken: string;
}
/** Accounts by label, the short name the owner picked. */
export type Accounts = Record<string, Account>;

const KEY = 'gmail:accounts';

/** Every connected Gmail account. One encrypted record, so addresses are not readable in storage either. */
export async function loadAccounts(env: Env): Promise<Accounts> {
  const sealed = await env.HUB_KV.get(KEY);
  if (!sealed) return {};
  const accounts = await unseal<Accounts>(env, KEY, sealed);
  if (!accounts) {
    console.error({ event: 'accounts_unreadable', hint: 'Was GOOGLE_CLIENT_SECRET replaced? Add the accounts again.' });
  }
  return accounts ?? {};
}

export async function saveAccounts(env: Env, accounts: Accounts): Promise<void> {
  await env.HUB_KV.put(KEY, await seal(env, KEY, accounts));
}
