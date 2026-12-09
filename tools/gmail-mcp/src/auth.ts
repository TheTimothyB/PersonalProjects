import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  AUTH_URL,
  CONFIG_DIR,
  API_BASE,
  SCOPE,
  TOKEN_URL,
  loadClient,
  loadTokens,
  saveTokens,
} from './config.js';

const b64url = (b: Buffer) => b.toString('base64url');

function openBrowser(url: string): void {
  const [cmd, args]: [string, string[]] =
    process.platform === 'win32'
      ? // rundll32 avoids cmd.exe mangling the & characters in the URL.
        ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  // A missing launcher is reported as an async 'error' event; swallow it, since the URL is printed too.
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

async function authorize(): Promise<{ refresh_token: string; access_token: string }> {
  const client = loadClient();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname !== '/') {
        res.writeHead(404).end();
        return;
      }
      const err = u.searchParams.get('error');
      const gotCode = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      res.writeHead(200, { 'content-type': 'text/html' });
      if (err || !gotCode || gotState !== state) {
        res.end('<h3>Authorization failed. You can close this tab.</h3>');
        server.close();
        reject(new Error(err ? `Google returned: ${err}` : 'Bad response from Google (state mismatch).'));
        return;
      }
      res.end('<h3>Authorized. You can close this tab and go back to the terminal.</h3>');
      const port = (server.address() as { port: number }).port;
      server.close();
      resolve({ code: gotCode, redirectUri: `http://127.0.0.1:${port}` });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      const redirect = `http://127.0.0.1:${port}`;
      const url =
        `${AUTH_URL}?` +
        new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: redirect,
          response_type: 'code',
          scope: SCOPE,
          access_type: 'offline',
          prompt: 'consent',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
        }).toString();
      console.log('\nOpening your browser. If nothing opens, paste this URL into it:\n');
      console.log(url + '\n');
      openBrowser(url);
    });
    setTimeout(() => {
      server.close();
      reject(new Error('Timed out after 5 minutes waiting for authorization.'));
    }, 5 * 60 * 1000).unref();
  });

  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
  });
  const json = (await resp.json()) as { refresh_token?: string; access_token?: string; error_description?: string };
  if (!resp.ok || !json.refresh_token || !json.access_token) {
    throw new Error(`Token exchange failed: ${json.error_description ?? resp.status}`);
  }
  return { refresh_token: json.refresh_token, access_token: json.access_token };
}

async function main(): Promise<void> {
  const [cmd, label] = process.argv.slice(2);
  const store = loadTokens();

  if (cmd === 'list') {
    const entries = Object.entries(store);
    if (!entries.length) console.log('No accounts yet. Run: node dist/auth.js add <label>');
    for (const [l, a] of entries) console.log(`${l}\t${a.email}`);
    console.log(`\nConfig folder: ${CONFIG_DIR}`);
    return;
  }

  if (cmd === 'remove' && label) {
    if (!store[label]) throw new Error(`No account labelled "${label}".`);
    delete store[label];
    saveTokens(store);
    console.log(`Removed "${label}" locally. To revoke Google's side too, go to myaccount.google.com/permissions.`);
    return;
  }

  if (cmd === 'add' && label) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(label)) throw new Error('Label must be 1-32 letters, digits, - or _.');
    const { refresh_token, access_token } = await authorize();
    const r = await fetch(`${API_BASE}/users/me/profile`, { headers: { authorization: `Bearer ${access_token}` } });
    if (!r.ok) throw new Error(`Could not read the account profile (${r.status}).`);
    const { emailAddress } = (await r.json()) as { emailAddress: string };
    store[label] = { email: emailAddress, refresh_token };
    saveTokens(store);
    console.log(`Saved "${label}" = ${emailAddress}`);
    return;
  }

  console.log('Usage:\n  node dist/auth.js add <label>\n  node dist/auth.js list\n  node dist/auth.js remove <label>');
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(`Error: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
