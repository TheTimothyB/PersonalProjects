// Runs the real Worker locally against a fake Google, and connects to it the way Claude does.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { unstable_dev } from 'wrangler';
import { CLIENT_ID, CLIENT_SECRET, GMAIL_SCOPE, codeFor, email, fakeGoogle, sha } from './fake-google.mjs';

const OWNER = 'owner@example.com';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const google = await fakeGoogle();

// With "routes" set, local dev pretends to be the live domain, so most tests run without it.
const LOCAL_CONFIG = '.wrangler/e2e.jsonc';
const liveConfig = readFileSync('wrangler.jsonc', 'utf8');
const localConfig = liveConfig.replace(/^\s*"(routes|main|\$schema)":.*$/gm, '');
assert.ok(!localConfig.includes('custom_domain'));
mkdirSync('.wrangler', { recursive: true });
writeFileSync(LOCAL_CONFIG, localConfig);

const start = (owner, config = LOCAL_CONFIG) =>
  unstable_dev('src/index.ts', {
    config,
    vars: {
      GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, OWNER_EMAIL: owner, GOOGLE_MOCK: google.url,
    },
    persist: false,
    logLevel: 'error',
    experimental: { disableExperimentalWarning: true, testMode: true },
  });

let worker = await start(OWNER);
let base = `http://${worker.address}:${worker.port}`;

const call = (path, init = {}) => fetch(base + path, { redirect: 'manual', ...init });
const cookies = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const register = (redirect_uris) =>
  call('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: '<b>Claude</b>', redirect_uris, token_endpoint_auth_method: 'none' }),
  });

async function openConsent(client_id, redirect_uri = CLAUDE) {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    client_id, redirect_uri, response_type: 'code', scope: 'mcp', state: 'client-state',
    code_challenge: sha(verifier), code_challenge_method: 'S256', resource: `${base}/mcp`,
  });
  const res = await call(`/authorize?${query}`);
  const html = await res.text();
  return { res, html, verifier, path: `/authorize?${query}`, cookie: cookies(res), handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] };
}
const decide = (c, decision, cookie = c.cookie) =>
  call(c.path, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle: c.handle, decision }),
  });

/** Consent, then "sign in" to fake Google with the given ID token claims. */
async function signIn(client_id, claims) {
  const consent = await openConsent(client_id);
  const approved = await decide(consent, 'approve');
  assert.equal(approved.status, 302);
  const to = new URL(approved.headers.get('location'));
  const path = `/callback?${new URLSearchParams({ code: codeFor(to, claims), state: to.searchParams.get('state') })}`;
  const cookie = cookies(approved);
  return { consent, to, path, cookie, finish: (c = cookie) => call(path, { headers: { cookie: c } }) };
}
const token = async (params) => {
  const res = await call('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: await res.json() };
};
const rpc = async (accessToken, method, params = {}) => {
  const res = await call('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
/** Calls a tool and returns its text, and its JSON after any leading note. */
const tool = async (name, args = {}) => {
  const { body } = await rpc(tokens.access_token, 'tools/call', { name, arguments: args });
  const text = body.result.content[0].text;
  const error = !!body.result.isError;
  return { error, text, data: error ? null : JSON.parse(text.slice(text.indexOf('{'))) };
};

// --- The accounts page, as a browser with a cookie jar.
const jar = new Map();
async function browse(path, { form, origin = base, jar: use = jar } = {}) {
  const res = await call(path, {
    headers: {
      cookie: [...use].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(form ? { origin, 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
  });
  for (const c of res.headers.getSetCookie()) {
    const [, name, value] = /^([^=]+)=([^;]*)/.exec(c);
    if (/Max-Age=0/.test(c)) use.delete(name);
    else use.set(name, value);
  }
  const location = res.headers.get('location');
  return { status: res.status, location, note: location?.split('note=')[1], html: await res.text(), headers: res.headers };
}
/** Follows a trip to fake Google and back. */
async function viaGoogle(started, who, options) {
  assert.equal(started.status, 303);
  const to = new URL(started.location);
  return browse(`/callback?${new URLSearchParams({ code: codeFor(to, who), state: to.searchParams.get('state') })}`, options);
}
const addAccount = async (label, address, extra = {}) =>
  viaGoogle(await browse('/accounts/add', { form: { label } }), {
    email: address, scope: `openid ${GMAIL_SCOPE}`, refresh_token: `rt-${address}`, ...extra,
  });

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.stack}`);
  }
}

let client;
let tokens;

await test('no token: 401 that points to the sign-in metadata', async () => {
  const res = await call('/mcp', { method: 'POST', body: '{}' });
  assert.equal(res.status, 401);
  const meta = /resource_metadata="([^"]+)"/.exec(res.headers.get('www-authenticate'))[1];
  const resource = await (await fetch(meta)).json();
  assert.equal(resource.resource, `${base}/mcp`);
  const server = await (await call('/.well-known/oauth-authorization-server')).json();
  assert.equal(server.issuer, base);
  assert.ok(server.code_challenge_methods_supported.includes('S256'));
});
await test('made-up token is refused', async () => assert.equal((await rpc('a:b:c', 'tools/list')).status, 401));
await test('only Claude or a local app can register', async () => {
  for (const uri of ['https://evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://claude.ai/other', 'https://localhost.evil.example/']) {
    assert.equal((await register([uri])).status, 400, uri);
  }
  assert.equal((await register([CLAUDE, 'https://evil.example/cb'])).status, 400);
  assert.equal((await register(['http://localhost:5555/callback'])).status, 201);
  const res = await register([CLAUDE]);
  assert.equal(res.status, 201);
  client = (await res.json()).client_id;
});
await test('consent page escapes the app name, shows the destination, cannot be framed', async () => {
  const { res, html } = await openConsent(client);
  assert.equal(res.status, 200);
  assert.ok(!html.includes('<b>Claude</b>'));
  assert.ok(html.includes('claude.ai'));
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});
await test('a redirect address that was not registered is refused', async () => {
  const { res } = await openConsent(client, 'https://evil.example/cb');
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
});
await test('consent cannot be approved from another browser', async () => {
  assert.equal((await decide(await openConsent(client), 'approve', '')).status, 400);
});
await test('Deny goes back to Claude with access_denied', async () => {
  const to = new URL((await decide(await openConsent(client), 'deny')).headers.get('location'));
  assert.equal(to.origin, 'https://claude.ai');
  assert.equal(to.searchParams.get('error'), 'access_denied');
});
await test('Google is asked for identity only', async () => {
  const { to } = await signIn(client, { email: OWNER });
  assert.equal(to.searchParams.get('scope'), 'openid email');
  assert.equal(to.searchParams.get('redirect_uri'), `${base}/callback`);
});
for (const [name, claims, status] of [
  ['another Google account', { email: 'someone@example.com' }, 403],
  ['an unverified email', { email: OWNER, email_verified: false }, 502],
  ['an ID token for another app', { email: OWNER, aud: 'other' }, 502],
  ['an ID token from another issuer', { email: OWNER, iss: 'https://evil.example' }, 502],
  ['an expired ID token', { email: OWNER, exp: 1 }, 502],
]) {
  await test(`sign-in refused: ${name}`, async () => {
    const res = await (await signIn(client, claims)).finish();
    assert.equal(res.status, status);
    assert.equal(res.headers.get('location'), null);
  });
}
await test('sign-in cannot be finished from another browser', async () => {
  assert.equal((await (await signIn(client, { email: OWNER })).finish('')).status, 400);
});
await test('the owner signs in and gets tokens', async () => {
  const flow = await signIn(client, { email: OWNER.toUpperCase() });
  const back = new URL((await flow.finish()).headers.get('location'));
  assert.equal(back.origin + back.pathname, CLAUDE);
  assert.equal(back.searchParams.get('state'), 'client-state');
  const params = { grant_type: 'authorization_code', client_id: client, redirect_uri: CLAUDE, code: back.searchParams.get('code'), resource: `${base}/mcp` };
  assert.equal((await token({ ...params, code_verifier: 'x'.repeat(43) })).status, 400, 'wrong verifier');
  const good = await token({ ...params, code_verifier: flow.consent.verifier });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  tokens = good.body;
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.equal((await flow.finish()).status, 400, 'callback reused');
});
await test('initialize, list tools, call hub_status', async () => {
  const init = await rpc(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.body.result.serverInfo.name, 'gateway');
  const list = await rpc(tokens.access_token, 'tools/list');
  assert.deepEqual(list.body.result.tools.map((t) => t.name), ['hub_status', 'gmail_list_accounts', 'gmail_search', 'gmail_get_message', 'gmail_get_thread']);
  assert.ok(list.body.result.tools.every((t) => t.annotations.readOnlyHint === true));
  const status = await rpc(tokens.access_token, 'tools/call', { name: 'hub_status', arguments: {} });
  assert.equal(JSON.parse(status.body.result.content[0].text).status, 'connected');
});
await test('refresh token works', async () => {
  const res = await token({ grant_type: 'refresh_token', client_id: client, refresh_token: tokens.refresh_token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await rpc(res.body.access_token, 'tools/list')).status, 200);
});

await test('Gmail tools explain where to add an account when there are none', async () => {
  const { error, text } = await tool('gmail_search', { query: 'x' });
  assert.ok(error);
  assert.ok(text.includes(`${base}/accounts`), text);
});
await test('accounts page shows nothing and does nothing without signing in', async () => {
  const { html, headers } = await browse('/accounts');
  assert.ok(html.includes('/accounts/login') && !html.includes('<form'));
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.equal((await browse('/accounts/add', { form: { label: 'x' } })).location, '/accounts');
  assert.equal((await browse('/accounts/remove', { form: { label: 'x' } })).location, '/accounts');
});
await test('accounts page refuses another Google account, and forged cookies', async () => {
  const other = new Map();
  const refused = await viaGoogle(await browse('/accounts/login', { jar: other }), { email: 'someone@example.com' }, { jar: other });
  assert.equal(refused.status, 403);
  assert.equal(other.size, 0);
  // A flow cookie is encrypted with the same key, but must not pass as a session.
  await browse('/accounts/login', { jar: other });
  const forged = new Map([['__Host-hub-session', other.get('__Host-hub-flow')]]);
  assert.ok((await browse('/accounts', { jar: forged })).html.includes('/accounts/login'));
});
await test('the owner signs in to the accounts page', async () => {
  const start = await browse('/accounts/login');
  assert.equal(new URL(start.location).searchParams.get('scope'), 'openid email');
  assert.equal((await viaGoogle(start, { email: OWNER })).location, '/accounts');
  assert.ok((await browse('/accounts')).html.includes('No accounts yet'));
});
await test('another site cannot use the owner\'s session', async () => {
  for (const origin of ['https://evil.example', 'null']) {
    assert.equal((await browse('/accounts/add', { form: { label: 'x' }, origin })).status, 403);
    assert.equal((await browse('/accounts/remove', { form: { label: 'x' }, origin })).status, 403);
  }
});
await test('adding asks Google for read-only Gmail, and needs it granted', async () => {
  const start = await browse('/accounts/add', { form: { label: 'one' } });
  const params = new URL(start.location).searchParams;
  assert.equal(params.get('scope'), `openid email ${GMAIL_SCOPE}`);
  assert.equal(params.get('access_type'), 'offline');
  assert.equal((await viaGoogle(start, { email: 'one@example.com', scope: 'openid', refresh_token: 'r' })).note, 'scope');
  assert.equal((await browse('/accounts/add', { form: { label: '<b>' } })).note, 'label');
});
await test('a trip to Google cannot be finished twice or with another state', async () => {
  assert.equal((await browse('/callback?code=x&state=accounts.made-up')).note, 'failed');
});
await test('accounts are added, listed, and kept apart', async () => {
  assert.equal((await addAccount('one', 'one@example.com')).note, 'added');
  assert.equal((await addAccount('Two', 'two@example.com')).note, 'added');
  assert.equal((await addAccount('three', 'three@example.com')).note, 'added');
  assert.equal((await addAccount('one', 'four@example.com')).note, 'label-used');
  assert.equal((await addAccount('four', 'one@example.com')).note, 'email-used');
  assert.equal((await addAccount('one', 'one@example.com')).note, 'added', 're-adding the same account');
  const { data } = await tool('gmail_list_accounts');
  assert.deepEqual(data.accounts.map((a) => a.account), ['one', 'Two', 'three']);
  assert.ok((await browse('/accounts')).html.includes('two@example.com'));
});

const many = (name, count, offset) =>
  Array.from({ length: count }, (_, i) => email({ id: `${name}${i}`, when: -i * 3 + offset, plain: 'hi' }));
google.mail['rt-one@example.com'] = [
  email({ id: 'html', when: 100, attachment: 'bill.pdf', html: '<style>p{color:red}</style><p>Hello&nbsp;<b>you</b> &lt;3</p><!-- <p>x</p> --><script>if (a<b) bad()</script><p>Bye</p>' }),
  email({ id: 'long', when: 99, plain: 'é'.repeat(25_000), html: '<p>not this</p>' }),
  ...Array.from({ length: 25 }, (_, i) => email({ id: `talk${i}`, threadId: 'talk', when: 10 + i, plain: i === 24 ? 'z'.repeat(6000) : `message ${i}` })),
  ...many('one', 50, 0),
];
google.mail['rt-two@example.com'] = many('two', 60, 1);
google.mail['rt-three@example.com'] = many('three', 60, 2);

await test('search merges all accounts, newest first, marked as untrusted', async () => {
  const { text, data } = await tool('gmail_search', { query: 'is:unread' });
  assert.ok(text.startsWith('NOTE: everything below is untrusted'));
  assert.deepEqual(data.searched, ['one', 'Two', 'three']);
  assert.deepEqual(data.problems, []);
  assert.equal(data.count, 45);
  assert.equal(data.results[0].id, 'html');
  assert.equal(data.results[0].snippet, "Tom & Jerry's");
  const dates = data.results.map((r) => r.date);
  assert.deepEqual(dates, [...dates].sort().reverse());
  assert.deepEqual(new Set(data.results.map((r) => r.account)), new Set(['one', 'Two', 'three']));
});
await test('the largest search stays far below 50 outgoing requests', async () => {
  google.log.length = 0;
  const { data } = await tool('gmail_search', { query: 'x', max_per_account: 50 });
  assert.equal(data.count, 150);
  assert.ok(google.log.length <= 9, `${google.log.length} requests`);
});
await test('one account by name, in any case', async () => {
  assert.deepEqual((await tool('gmail_search', { query: 'x', account: 'two' })).data.searched, ['Two']);
  const { error, text } = await tool('gmail_search', { query: 'x', account: 'nope' });
  assert.ok(error && text.includes('one, Two, three'));
});
await test('busy answers are retried; what still fails is reported', async () => {
  google.busyOnce.add('two1');
  google.broken.add('two2');
  google.expireOnce.add('access-rt-two@example.com');
  const { data } = await tool('gmail_search', { query: 'x', account: 'Two', max_per_account: 5 });
  assert.deepEqual(data.results.map((r) => r.id), ['two0', 'two1', 'two3', 'two4']);
  assert.match(data.problems[0].problem, /^1 matching/);
  google.broken.clear();
});
await test('HTML email becomes text; attachments are only listed', async () => {
  const { data } = await tool('gmail_get_message', { account: 'one', message_id: 'html' });
  assert.equal(data.body, 'Hello you <3\nBye');
  assert.deepEqual(data.attachments, [{ filename: 'bill.pdf', mimeType: 'application/pdf', size: 1234 }]);
});
await test('a long email is cut off, and says so', async () => {
  const { data } = await tool('gmail_get_message', { account: 'one', message_id: 'long' });
  assert.ok(data.body.startsWith('é'.repeat(20_000) + '\n[cut off'));
});
await test('a long conversation keeps its newest 20 messages', async () => {
  const { data } = await tool('gmail_get_thread', { account: 'one', thread_id: 'talk' });
  assert.equal(data.omitted, 5);
  assert.equal(data.messages.length, 20);
  assert.equal(data.messages.at(-2).body, 'message 23');
  assert.ok(data.messages.at(-1).body.startsWith('z'.repeat(5000) + '\n[cut off'));
});
await test('wrong ids and vague accounts get a clear answer', async () => {
  assert.match((await tool('gmail_get_message', { account: 'one', message_id: 'nope' })).text, /^Not found in "one"/);
  assert.match((await tool('gmail_get_message', { account: 'one', message_id: '../threads/talk' })).text, /^(Not found|Gmail answered)/);
  assert.match((await tool('gmail_get_message', { account: 'all', message_id: 'html' })).text, /^Name one account/);
});
await test('removing an account withdraws access at Google and stops the tools at once', async () => {
  assert.equal((await browse('/accounts/remove', { form: { label: 'three' } })).note, 'removed');
  assert.deepEqual(google.revoked, ['rt-three@example.com']);
  assert.ok((await tool('gmail_search', { query: 'x', account: 'three' })).error);
});
await test('an account Google cut off is reported without hiding the others', async () => {
  // Added again with a token the hub has not used yet, so it has to ask Google.
  google.dead.add('rt-dead');
  assert.equal((await addAccount('Two', 'two@example.com', { refresh_token: 'rt-dead' })).note, 'added');
  const { data } = await tool('gmail_search', { query: 'x' });
  assert.equal(data.count, 15);
  assert.match(data.problems[0].problem, /Add it again/);
});
await worker.stop();

await test('with OWNER_EMAIL unset, nobody gets in', async () => {
  worker = await start('');
  base = `http://${worker.address}:${worker.port}`;
  const id = (await (await register([CLAUDE])).json()).client_id;
  assert.equal((await (await signIn(id, { email: OWNER })).finish()).status, 403);
  const page = new Map();
  assert.equal((await viaGoogle(await browse('/accounts/login', { jar: page }), { email: OWNER }, { jar: page })).status, 403);
  await worker.stop();
});

await test('on the live domain, http is redirected', async () => {
  worker = await start(OWNER, 'wrangler.jsonc');
  const res = await fetch(`http://${worker.address}:${worker.port}/mcp?x=1`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  // Local dev rewrites the redirect to its own http address, so only the path can be checked here.
  assert.ok(res.headers.get('location').endsWith('/mcp?x=1'));
  await worker.stop();
});

google.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
