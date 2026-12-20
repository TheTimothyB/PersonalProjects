// A stand-in for Google sign-in and the Gmail API.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export const CLIENT_ID = 'test-client';
export const CLIENT_SECRET = 'test-secret';
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

const b64 = (s) => Buffer.from(s).toString('base64url');
export const sha = (v) => createHash('sha256').update(v).digest('base64url');

/** The "code" Google would send back. It says who signed in, and how the answer should be wrong, if at all. */
export const codeFor = (googleUrl, who) =>
  b64(JSON.stringify({ challenge: googleUrl.searchParams.get('code_challenge'), ...who }));

export async function fakeGoogle() {
  const state = {
    /** Every request received, as "METHOD /path". */
    log: [],
    revoked: [],
    /** Refresh tokens Google no longer accepts. */
    dead: new Set(),
    /** Message ids that answer "busy" once, or always. */
    busyOnce: new Set(),
    broken: new Set(),
    /** Access tokens to reject once, as if they had expired early. */
    expireOnce: new Set(),
    /** Messages by refresh token. */
    mail: {},
  };

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://fake');
    state.log.push(`${req.method} ${url.pathname}`);
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      if (form.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'refresh_token') {
        const rt = form.get('refresh_token');
        if (state.dead.has(rt)) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: `access-${rt}`, expires_in: 3600 });
      }
      const { challenge, scope, refresh_token, ...claims } = JSON.parse(Buffer.from(form.get('code'), 'base64url').toString());
      if (sha(form.get('code_verifier') ?? '') !== challenge) return json(400, { error: 'invalid_grant' });
      const id = {
        iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: '1', email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 600, ...claims,
      };
      return json(200, { id_token: `x.${b64(JSON.stringify(id))}.x`, scope, refresh_token });
    }
    if (url.pathname === '/revoke') {
      state.revoked.push(new URLSearchParams(body).get('token'));
      return json(200, {});
    }

    const access = req.headers.authorization?.replace('Bearer ', '');
    const mail = state.mail[access?.replace('access-', '')];
    if (!mail || state.expireOnce.delete(access)) return json(401, {});

    const gmail = (path) => {
      const u = new URL(path, 'http://fake');
      const [, kind, id] = /^\/gmail\/v1\/users\/me\/(messages|threads)(?:\/([^/]+))?$/.exec(u.pathname) ?? [];
      if (kind === 'messages' && !id) {
        return [200, { messages: mail.slice(0, Number(u.searchParams.get('maxResults'))).map((m) => ({ id: m.id })) }];
      }
      if (state.broken.has(id) || state.busyOnce.delete(id)) return [429, {}];
      if (kind === 'threads') {
        const messages = mail.filter((m) => m.threadId === id);
        return messages.length ? [200, { messages }] : [404, {}];
      }
      const found = mail.find((m) => m.id === id);
      return found ? [200, found] : [404, {}];
    };

    if (url.pathname === '/batch/gmail/v1') {
      const boundary = /boundary=(\S+)/.exec(req.headers['content-type'])[1];
      const parts = body.split(`--${boundary}`).slice(1, -1).map((part) => {
        const id = /Content-ID: <(\d+)>/.exec(part)[1];
        const [status, value] = gmail(/\r\n\r\nGET (\S+)\r\n/.exec(part)[1]);
        return `--batch_x\r\nContent-Type: application/http\r\nContent-ID: <response-${id}>\r\n\r\nHTTP/1.1 ${status} X\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(value, null, 2)}\r\n`;
      });
      res.writeHead(200, { 'content-type': 'multipart/mixed; boundary=batch_x' });
      // Real answers can come back in any order.
      return res.end(`${parts.reverse().join('')}--batch_x--`);
    }
    return json(...gmail(req.url));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { ...state, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** A message as Gmail's API returns it. `when` is minutes after a fixed moment. */
export function email({ id, threadId = `t-${id}`, when = 0, from = 'a@example.com', subject = id, plain, html, attachment }) {
  const part = (mimeType, text) => ({ mimeType, filename: '', body: { size: text.length, data: b64(text) } });
  const parts = [];
  if (plain !== undefined) parts.push(part('text/plain', plain));
  if (html !== undefined) parts.push(part('text/html', html));
  if (attachment) parts.push({ mimeType: 'application/pdf', filename: attachment, body: { size: 1234, attachmentId: 'x' } });
  return {
    id, threadId, labelIds: ['INBOX'], snippet: 'Tom &amp; Jerry&#39;s',
    internalDate: String(Date.UTC(2026, 11, 1) + when * 60_000),
    payload: {
      mimeType: 'multipart/mixed',
      headers: [{ name: 'From', value: from }, { name: 'To', value: 'me@example.com' }, { name: 'Subject', value: subject }],
      parts,
    },
  };
}
