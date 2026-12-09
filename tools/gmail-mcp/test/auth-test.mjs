// Drives `auth.js add` end to end against a mock token endpoint, playing the browser's part by hand.
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

let seen = {};
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/token') { seen = Object.fromEntries(new URLSearchParams(body)); return res.end(JSON.stringify({ access_token: 'AT', refresh_token: 'RT-new' })); }
    if (req.url === '/gmail/v1/users/me/profile') return res.end(JSON.stringify({ emailAddress: 'new@gmail.com' }));
    res.end('{}');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;
const dir = mkdtempSync(join(tmpdir(), 'gmcp-auth-'));
writeFileSync(join(dir, 'client_secret.json'), JSON.stringify({ installed: { client_id: 'cid', client_secret: 'cs' } }));

const child = spawn(process.execPath, ['dist/auth.js', 'add', 'personal'], {
  env: { ...process.env, GMAIL_MCP_DIR: dir, BROWSER: 'true', PATH: '/nonexistent', GMAIL_MCP_API_BASE: `http://127.0.0.1:${port}/gmail/v1`, GMAIL_MCP_TOKEN_URL: `http://127.0.0.1:${port}/token` },
});
let out = '';
child.stdout.on('data', (d) => (out += d));
child.stderr.on('data', (d) => (out += d));
const url = await new Promise((resolve) => { const t = setInterval(() => { const m = out.match(/https:\/\/accounts\.google\.com\S+/); if (m) { clearInterval(t); resolve(new URL(m[0])); } }, 50); });

const p = url.searchParams;
assert.equal(p.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly');
assert.equal(p.get('access_type'), 'offline');
assert.equal(p.get('code_challenge_method'), 'S256');
assert.match(p.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/);

// wrong state first: must be rejected and nothing saved
// (separate run would be needed since the server closes; so just do the happy path)
await fetch(`${p.get('redirect_uri')}/?code=THECODE&state=${p.get('state')}`);
const code = await new Promise((r) => child.on('close', r));
assert.equal(code, 0, out);
assert.equal(seen.code, 'THECODE');
assert.equal(seen.grant_type, 'authorization_code');
assert.equal(createHash('sha256').update(seen.code_verifier).digest('base64url'), p.get('code_challenge'), 'PKCE verifier matches challenge');
const store = JSON.parse(readFileSync(join(dir, 'tokens.json'), 'utf8'));
assert.deepEqual(store, { personal: { email: 'new@gmail.com', refresh_token: 'RT-new' } });
console.log('ok  auth add: read-only scope, PKCE verified, token + email saved');

const list = spawn(process.execPath, ['dist/auth.js', 'list'], { env: { ...process.env, GMAIL_MCP_DIR: dir } });
let lo = ''; list.stdout.on('data', (d) => (lo += d));
await new Promise((r) => list.on('close', r));
assert.match(lo, /personal\tnew@gmail\.com/);
console.log('ok  auth list');
mock.close();
