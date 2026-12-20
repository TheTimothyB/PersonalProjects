import { isOwner, type Env } from '../env';
import { GMAIL_SCOPE, exchangeCode, googleUrl, randomToken, revoke, type GoogleSignIn } from '../google';
import { escapeHtml, message, page, redirect } from '../html';
import { seal, unseal } from '../seal';
import { loadAccounts, saveAccounts } from './store';

const SESSION = '__Host-hub-session';
const FLOW = '__Host-hub-flow';
const SESSION_SECONDS = 60 * 60;
const FLOW_SECONDS = 10 * 60;
const LABEL = /^[A-Za-z0-9_-]{1,32}$/;

/** Marks this page's trips to Google, which share /callback with Claude's sign-in. */
export const STATE_PREFIX = 'accounts.';

type Start = { kind: 'login' } | { kind: 'add'; label: string };
type Flow = Start & { state: string; verifier: string; exp: number };

// Fixed texts picked by code, so a link to this page can't put words in its mouth.
const NOTES: Record<string, string> = {
  added: 'Account added. Claude can use it within a minute.',
  removed: 'Account removed, and its access was withdrawn at Google.',
  'removed-only': 'Account removed here, but Google did not confirm. Also check myaccount.google.com/permissions.',
  cancelled: 'Google sign-in was cancelled. Nothing changed.',
  label: 'Use 1 to 32 letters, digits, - or _ for the name.',
  'label-used': 'That name already belongs to another account. Pick a different one.',
  'email-used': 'That Gmail account is already connected under another name.',
  scope: 'Google did not grant access to read mail. Try again and tick the Gmail box.',
  failed: 'Google sign-in did not complete. Try again.',
};

const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

async function readCookie<T extends { exp: number }>(env: Env, req: Request, name: string): Promise<T | null> {
  const pair = req.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`));
  const value = pair ? await unseal<T>(env, name, pair.slice(name.length + 1)) : null;
  return value && value.exp > Date.now() ? value : null;
}

async function signedIn(env: Env, req: Request): Promise<boolean> {
  const session = await readCookie<{ email: string; exp: number }>(env, req, SESSION);
  return isOwner(env, session?.email);
}

const back = (note?: string, headers?: Headers) => redirect(note ? `/accounts?note=${note}` : '/accounts', headers, 303);

async function toGoogle(env: Env, req: Request, start: Start): Promise<Response> {
  const flow: Flow = {
    ...start,
    state: STATE_PREFIX + randomToken(),
    verifier: randomToken(),
    exp: Date.now() + FLOW_SECONDS * 1000,
  };
  const headers = new Headers({ 'set-cookie': setCookie(FLOW, await seal(env, FLOW, flow), FLOW_SECONDS) });
  const access = start.kind === 'add' ? 'gmail' : 'identity';
  return redirect(await googleUrl(env, req, access, flow.state, flow.verifier), headers, 303);
}

async function show(env: Env, req: Request): Promise<Response> {
  const note = NOTES[new URL(req.url).searchParams.get('note') ?? ''];
  const noteHtml = note ? `<p class="note" role="status">${escapeHtml(note)}</p>` : '';
  if (!(await signedIn(env, req))) {
    return page(
      'Hub accounts',
      `${noteHtml}<p>This page is for the hub's owner.</p>
<p><a class="button primary" href="/accounts/login">Sign in with Google</a></p>`,
    );
  }
  const rows = Object.entries(await loadAccounts(env))
    .map(([label, a]) => {
      const name = escapeHtml(label);
      return `<li><span><strong>${name}</strong><small>${escapeHtml(a.email)}</small></span>
<form method="post" action="/accounts/remove"><input type="hidden" name="label" value="${name}">
<button aria-label="Remove ${name}">Remove</button></form></li>`;
    })
    .join('');
  return page(
    'Hub accounts',
    `${noteHtml}<h2>Gmail</h2>${rows ? `<ul>${rows}</ul>` : '<p>No accounts yet.</p>'}
<h3>Add an account</h3>
<p>Pick a short name, then choose the Gmail account at Google. The hub can read its mail, but never send, change or delete anything.</p>
<form class="add" method="post" action="/accounts/add">
<label>Name<input name="label" required maxlength="32" pattern="[A-Za-z0-9_\\-]+" autocomplete="off"></label>
<button class="primary">Continue to Google</button></form>`,
  );
}

export async function accountsPage(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'GET') {
    if (url.pathname === '/accounts') return show(env, req);
    if (url.pathname === '/accounts/login') return toGoogle(env, req, { kind: 'login' });
  }
  if (req.method === 'POST') {
    // Cookies alone are not enough: other sites on the same domain count as the same site.
    if (req.headers.get('origin') !== url.origin) {
      return message('Not allowed', 'That request did not come from this page.', 403);
    }
    if (!(await signedIn(env, req))) return back();
    const label = String((await req.formData()).get('label') ?? '').trim();
    if (url.pathname === '/accounts/add') {
      return LABEL.test(label) ? toGoogle(env, req, { kind: 'add', label }) : back('label');
    }
    if (url.pathname === '/accounts/remove') return remove(env, label);
  }
  return new Response('Not found', { status: 404 });
}

/** Back from Google, for a trip this page started. */
export async function accountsCallback(req: Request, env: Env): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const flow = await readCookie<Flow>(env, req, FLOW);
  const headers = new Headers({ 'set-cookie': setCookie(FLOW, '', 0) });
  if (!flow || flow.state !== params.get('state')) return back('failed', headers);
  const code = params.get('code');
  if (!code) return back('cancelled', headers);

  let google: GoogleSignIn;
  try {
    google = await exchangeCode(env, req, code, flow.verifier);
  } catch (e) {
    console.error({ event: 'google_sign_in_failed', error: e instanceof Error ? e.message : String(e) });
    return back('failed', headers);
  }

  if (flow.kind === 'login') {
    if (!isOwner(env, google.email)) {
      console.warn({ event: 'sign_in_refused' });
      return message('Not your hub', 'This hub is private. That Google account cannot use it.', 403, headers);
    }
    const session = { email: google.email, exp: Date.now() + SESSION_SECONDS * 1000 };
    headers.append('set-cookie', setCookie(SESSION, await seal(env, SESSION, session), SESSION_SECONDS));
    return back(undefined, headers);
  }

  if (!(await signedIn(env, req))) return back('failed', headers);
  if (!google.scopes.includes(GMAIL_SCOPE) || !google.refreshToken) return back('scope', headers);
  const accounts = await loadAccounts(env);
  const existing = Object.entries(accounts).find(([, a]) => a.email === google.email);
  if (existing && existing[0] !== flow.label) return back('email-used', headers);
  if (!existing && Object.hasOwn(accounts, flow.label)) return back('label-used', headers);
  accounts[flow.label] = { email: google.email, refreshToken: google.refreshToken };
  await saveAccounts(env, accounts);
  console.log({ event: 'gmail_account_added' });
  return back('added', headers);
}

async function remove(env: Env, label: string): Promise<Response> {
  const accounts = await loadAccounts(env);
  const account = Object.hasOwn(accounts, label) ? accounts[label] : undefined;
  if (!account) return back();
  delete accounts[label];
  await saveAccounts(env, accounts);
  const revoked = await revoke(env, account.refreshToken).catch(() => false);
  console.log({ event: 'gmail_account_removed', revoked });
  return back(revoked ? 'removed' : 'removed-only');
}
