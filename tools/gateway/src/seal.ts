import type { Env } from './env';

// One key for everything the hub encrypts, derived from the Google client secret. A refresh token is
// useless without that secret anyway, and this way there is no extra secret to look after. Replacing
// the client secret therefore means adding the accounts again.
let cached: { secret: string; key: Promise<CryptoKey> } | undefined;

function keyFor(env: Env): Promise<CryptoKey> {
  const secret = env.GOOGLE_CLIENT_SECRET;
  if (!secret) throw new Error('GOOGLE_CLIENT_SECRET is not set');
  if (cached?.secret !== secret) cached = { secret, key: derive(secret) };
  return cached.key;
}

async function derive(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode('gateway seal v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypts a value. `purpose` is bound in, so a value sealed for one use cannot be passed off as another. */
export async function seal(env: Env, purpose: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(purpose) },
    await keyFor(env),
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Buffer.concat([iv, new Uint8Array(data)]).toString('base64url');
}

/** The sealed value, or null if it was changed, sealed for something else, or sealed with another key. */
export async function unseal<T>(env: Env, purpose: string, sealed: string): Promise<T | null> {
  const key = await keyFor(env);
  const bytes = new Uint8Array(Buffer.from(sealed, 'base64url'));
  try {
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(purpose) },
      key,
      bytes.slice(12),
    );
    return JSON.parse(new TextDecoder().decode(data)) as T;
  } catch {
    return null;
  }
}
