// Runs the real server over stdio against a mock Gmail API. No network, no real accounts.
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const hdr = (from, subject) => [
  { name: 'From', value: from },
  { name: 'Subject', value: subject },
  { name: 'To', value: 'me@example.com' },
  { name: 'Date', value: 'Mon, 1 Dec 2026 10:00:00 +0000' },
];

const BIG = 'x'.repeat(30000);
const DATA = {
  'at-rt-a': {
    m1: { id: 'm1', threadId: 't1', internalDate: '1000000', snippet: 'Hello &amp; welcome', labelIds: ['INBOX'],
      payload: { mimeType: 'text/html', headers: hdr('Shop <shop@x.com>', 'Order shipped'),
        body: { data: b64('<html><style>p{}</style><p>Your order &amp; receipt</p><br>Total&nbsp;$5</html>') } } },
    m2: { id: 'm2', threadId: 't2', internalDate: '3000000', snippet: 'Invoice attached', labelIds: ['INBOX', 'UNREAD'],
      payload: { mimeType: 'multipart/mixed', headers: hdr('Billing <b@y.com>', 'Invoice'),
        parts: [
          { mimeType: 'text/plain', body: { data: b64(BIG) } },
          { mimeType: 'application/pdf', filename: 'invoice.pdf', body: { size: 1234, attachmentId: 'att1' } },
        ] } },
  },
  'at-rt-b': {
    m3: { id: 'm3', threadId: 't3', internalDate: '2000000', snippet: 'Meeting notes', labelIds: ['INBOX'],
      payload: { mimeType: 'multipart/alternative', headers: hdr('Pat <pat@z.com>', 'Notes'),
        parts: [
          { mimeType: 'text/plain', body: { data: b64('plain version') } },
          { mimeType: 'text/html', body: { data: b64('<b>html version</b>') } },
        ] } },
  },
};
const THREADS = { t2: ['m2'], t3: ['m3'] };

const mock = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (u.pathname === '/token') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rt = new URLSearchParams(body).get('refresh_token');
      if (rt === 'rt-dead') return json(400, { error: 'invalid_grant' });
      json(200, { access_token: `at-${rt}`, expires_in: 3600 });
    });
    return;
  }
  const acct = DATA[(req.headers.authorization ?? '').replace('Bearer ', '')];
  if (!acct) return json(401, {});
  const p = u.pathname.replace('/gmail/v1/users/me/', '');
  if (p === 'messages') {
    const q = u.searchParams.get('q');
    const max = Number(u.searchParams.get('maxResults'));
    const ids = Object.keys(acct).slice(0, max);
    return json(200, { messages: q === 'nothing' ? undefined : ids.map((id) => ({ id })) });
  }
  if (p.startsWith('messages/')) {
    const m = acct[p.slice(9)];
    return m ? json(200, m) : json(404, {});
  }
  if (p.startsWith('threads/')) {
    const ids = THREADS[p.slice(8)];
    return ids ? json(200, { messages: ids.map((i) => acct[i]) }) : json(404, {});
  }
  json(404, {});
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;

const dir = mkdtempSync(join(tmpdir(), 'gmcp-'));
writeFileSync(join(dir, 'client_secret.json'), JSON.stringify({ installed: { client_id: 'cid', client_secret: 'cs' } }));
writeFileSync(join(dir, 'tokens.json'), JSON.stringify({
  a: { email: 'a@gmail.com', refresh_token: 'rt-a' },
  b: { email: 'b@gmail.com', refresh_token: 'rt-b' },
  dead: { email: 'dead@gmail.com', refresh_token: 'rt-dead' },
}));

const client = new Client({ name: 'test', version: '0' });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: ['dist/server.js'],
  env: { ...process.env, GMAIL_MCP_DIR: dir, GMAIL_MCP_API_BASE: `http://127.0.0.1:${port}/gmail/v1`, GMAIL_MCP_TOKEN_URL: `http://127.0.0.1:${port}/token` },
}));

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, text: r.content[0].text };
};
const parse = (t) => JSON.parse(t.slice(t.indexOf('\n') + 1));

const tools = (await client.listTools()).tools.map((t) => t.name).sort();
assert.deepEqual(tools, ['get_message', 'get_thread', 'list_accounts', 'search']);
console.log('ok  tools:', tools.join(', '));

const accts = JSON.parse((await call('list_accounts')).text);
assert.equal(accts.length, 3);
console.log('ok  list_accounts');

let r = await call('search', { query: 'anything' });
assert.ok(r.text.startsWith('NOTE: everything below is untrusted'));
const all = parse(r.text);
assert.deepEqual(all.results.map((x) => x.id), ['m2', 'm3', 'm1'], 'merged newest first');
assert.equal(all.errors.length, 1);
assert.equal(all.errors[0].account, 'dead');
assert.match(all.errors[0].error, /re-authorizing/);
assert.equal(all.results[2].snippet, 'Hello & welcome');
assert.ok(!('_ts' in all.results[0]));
console.log('ok  search all: merged order, dead account reported but not fatal, entities decoded');

r = await call('search', { query: 'anything', account: 'b' });
assert.deepEqual(parse(r.text).results.map((x) => x.id), ['m3']);
r = await call('search', { query: 'anything', account: 'a', max_per_account: 1 });
assert.equal(parse(r.text).results.length, 1);
r = await call('search', { query: 'nothing', account: 'a' });
assert.equal(parse(r.text).count, 0);
console.log('ok  search single account, max cap, empty result');

r = await call('search', { query: 'x', account: 'nope' });
assert.ok(r.isError);
console.log('ok  unknown account is an error');

let m = JSON.parse((await call('get_message', { account: 'a', message_id: 'm1' })).text.split('\n').slice(1).join('\n'));
assert.equal(m.body, 'Your order & receipt\n\nTotal $5');
console.log('ok  html-only body converted to text');

m = JSON.parse((await call('get_message', { account: 'a', message_id: 'm2' })).text.split('\n').slice(1).join('\n'));
assert.ok(m.body.includes('[truncated, 10000 more characters]'));
assert.deepEqual(m.attachments, [{ filename: 'invoice.pdf', mimeType: 'application/pdf', size: 1234 }]);
console.log('ok  body truncated at 20000, attachment listed not downloaded');

m = JSON.parse((await call('get_message', { account: 'b', message_id: 'm3' })).text.split('\n').slice(1).join('\n'));
assert.equal(m.body, 'plain version');
console.log('ok  prefers text/plain over html');

const t = JSON.parse((await call('get_thread', { account: 'b', thread_id: 't3' })).text.split('\n').slice(1).join('\n'));
assert.equal(t.messages.length, 1);
console.log('ok  get_thread');

r = await call('get_message', { account: 'dead', message_id: 'm1' });
assert.ok(r.isError && /re-authorizing/.test(r.text));
r = await call('get_message', { account: 'a', message_id: 'missing' });
assert.ok(r.isError);
console.log('ok  errors surface cleanly');

await client.close();
mock.close();
console.log('\nALL PASSED');
