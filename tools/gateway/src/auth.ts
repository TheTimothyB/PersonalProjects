import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from '@cloudflare/workers-oauth-provider';
import { SCOPE, isOwner, type Env, type Props } from './env';
import { STATE_PREFIX, accountsCallback, accountsPage } from './gmail/page';
import { exchangeCode, googleUrl, randomToken, type GoogleSignIn } from './google';
import { escapeHtml, message, page, redirect } from './html';

const GRANTED = [SCOPE, 'offline_access'];
const CLAUDE_CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
export const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** Tokens may only be sent to Claude, or to an app on the owner's own computer (Claude Code). */
export function isAllowedRedirect(uri: unknown): boolean {
  if (typeof uri !== 'string') return false;
  if (CLAUDE_CALLBACKS.includes(uri)) return true;
  if (!URL.canParse(uri)) return false;
  const url = new URL(uri);
  return url.protocol === 'http:' && LOOPBACK.includes(url.hostname);
}

function consentBody(d: ConsentDescription, handle: string): string {
  const origin = d.clientDomain
    ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.`
    : 'This app registered itself, so its name is not verified.';
  const local = d.redirectIsLoopback
    ? '<p><strong>This gives access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>'
    : '';
  return `<p><strong>${escapeHtml(d.clientName)}</strong> wants to use every tool in your hub. ${origin}</p>
<p>Access will be sent to <strong>${escapeHtml(d.redirectHost)}</strong>.</p>${local}
<p>Next, you'll sign in with Google. Only the hub's owner can finish.</p>
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<button class="primary" name="decision" value="approve">Allow</button>
<button name="decision" value="deny">Deny</button></form>`;
}

async function authorize(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  if (req.method === 'GET') {
    const request = await oauth.parseAuthRequest(req);
    // Registration checks this too, but clients identified by a metadata URL never register.
    if (!isAllowedRedirect(request.redirectUri)) {
      return message('Not allowed', 'Only Claude can connect to this hub.', 403);
    }
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return page('Connect to your hub?', consentBody(details, consent.handle), 200, consent.headers);
  }

  if (req.method === 'POST') {
    const form = await req.formData();
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(req, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const approved = await oauth.approveConsent(req, handle, { scope: GRANTED });
    const verifier = randomToken();
    const { state, headers } = await oauth.beginUpstream(approved.request, {
      data: { verifier },
      headers: approved.headers,
    });
    return redirect(await googleUrl(env, req, 'identity', state, verifier), headers);
  }

  return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, POST' } });
}

async function callback(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const { request, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
  const code = new URL(req.url).searchParams.get('code');
  if (!code) return redirect(authorizationErrorRedirect(request, 'access_denied'), headers);

  let identity: GoogleSignIn;
  try {
    identity = await exchangeCode(env, req, code, data.verifier);
  } catch (e) {
    console.error({ event: 'google_sign_in_failed', error: e instanceof Error ? e.message : String(e) });
    return message('Sign-in failed', 'Google sign-in did not complete. Go back to Claude and connect again.', 502, headers);
  }
  if (!isOwner(env, identity.email)) {
    console.warn({ event: 'sign_in_refused' });
    return message('Not your hub', 'This hub is private. That Google account cannot use it.', 403, headers);
  }

  const props: Props = { email: identity.email };
  const { redirectTo } = await oauth.completeAuthorization({
    request,
    userId: identity.sub,
    metadata: {},
    scope: request.scope,
    props,
  });
  console.log({ event: 'connected', client: request.clientId });
  return redirect(redirectTo, headers);
}

/** Everything outside /mcp and the OAuth library's own endpoints. */
export const pages = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname, searchParams } = new URL(req.url);
    try {
      if (pathname === '/authorize') return await authorize(req, env);
      if (pathname === '/callback' && req.method === 'GET') {
        const ours = searchParams.get('state')?.startsWith(STATE_PREFIX);
        return await (ours ? accountsCallback(req, env) : callback(req, env));
      }
      if (pathname === '/accounts' || pathname.startsWith('/accounts/')) return await accountsPage(req, env);
    } catch (e) {
      if (e instanceof AuthorizationError) {
        // Errors can only be sent back to a client whose address is valid and on our list.
        if (e.redirectTo && isAllowedRedirect(e.redirectUri)) return Response.redirect(e.redirectTo, 302);
        return message('Could not connect', `${e.description} Go back to Claude and connect again.`, 400);
      }
      if (e instanceof CimdFetchError) return message('Could not connect', 'This app could not be verified.', 400);
      throw e;
    }
    if (pathname === '/') return message('Private hub', 'Nothing to see here. Connect from Claude.', 200);
    return new Response('Not found', { status: 404 });
  },
};
