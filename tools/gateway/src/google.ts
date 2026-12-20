import type { Env } from './env';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

/** Google's addresses, or the test mock's. */
export const endpoints = ({ GOOGLE_MOCK: mock }: Env) => ({
  auth: mock ? `${mock}/auth` : 'https://accounts.google.com/o/oauth2/v2/auth',
  token: mock ? `${mock}/token` : 'https://oauth2.googleapis.com/token',
  revoke: mock ? `${mock}/revoke` : 'https://oauth2.googleapis.com/revoke',
  gmail: mock ?? 'https://gmail.googleapis.com',
});

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/** The one redirect address registered with Google. */
export const callbackUrl = (req: Request) => new URL('/callback', req.url).toString();

export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

async function challenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/**
 * Where to send the browser. `identity` asks only who the user is. `gmail` also asks for lasting,
 * read-only access to their mail.
 */
export async function googleUrl(
  env: Env,
  req: Request,
  access: 'identity' | 'gmail',
  state: string,
  verifier: string,
): Promise<string> {
  const url = new URL(endpoints(env).auth);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: callbackUrl(req),
    response_type: 'code',
    scope: access === 'gmail' ? `openid email ${GMAIL_SCOPE}` : 'openid email',
    state,
    code_challenge: await challenge(verifier),
    code_challenge_method: 'S256',
    ...(access === 'gmail'
      ? { access_type: 'offline', prompt: 'consent select_account' }
      : { prompt: 'select_account' }),
  }).toString();
  return url.toString();
}

interface IdClaims {
  iss: string;
  aud: string;
  exp: number;
  sub: string;
  email?: string;
  email_verified?: boolean;
}

export interface GoogleSignIn {
  sub: string;
  email: string;
  scopes: string[];
  refreshToken?: string;
}

/** Trades the code for the signed-in user's verified email and tokens. Throws if anything is off. */
export async function exchangeCode(env: Env, req: Request, code: string, verifier: string): Promise<GoogleSignIn> {
  const resp = await fetch(endpoints(env).token, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: callbackUrl(req),
      grant_type: 'authorization_code',
    }),
  });
  const json = (await resp.json()) as {
    id_token?: string;
    refresh_token?: string;
    scope?: string;
    error?: string;
  };
  const payload = json.id_token?.split('.')[1];
  if (!resp.ok || !payload) throw new Error(`Google token exchange failed: ${json.error ?? resp.status}`);

  // The ID token came straight from Google over TLS, so OpenID Connect (3.1.3.7) lets us rely on
  // that instead of checking its signature. The claims still have to match.
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdClaims;
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw new Error('Wrong issuer');
  if (claims.aud !== env.GOOGLE_CLIENT_ID) throw new Error('Wrong audience');
  if (claims.exp * 1000 < Date.now()) throw new Error('Expired ID token');
  if (!claims.email || claims.email_verified !== true) throw new Error('Email not verified');
  return {
    sub: claims.sub,
    email: claims.email,
    scopes: json.scope?.split(' ') ?? [],
    refreshToken: json.refresh_token,
  };
}

/** Withdraws the hub's access on Google's side. Returns whether Google confirmed it. */
export async function revoke(env: Env, token: string): Promise<boolean> {
  const resp = await fetch(endpoints(env).revoke, { method: 'POST', body: new URLSearchParams({ token }) });
  await resp.body?.cancel();
  return resp.ok;
}
