import { API_BASE, TOKEN_URL, loadClient, loadTokens } from './config.js';

export const MAX_BODY_CHARS = 20_000;
export const MAX_THREAD_MESSAGES = 20;

export class AccountError extends Error {}

const tokenCache = new Map<string, { token: string; expires: number }>();

async function accessToken(label: string): Promise<string> {
  const cached = tokenCache.get(label);
  if (cached && cached.expires > Date.now() + 30_000) return cached.token;

  const acct = loadTokens()[label];
  if (!acct) throw new AccountError(`Unknown account "${label}".`);
  const client = loadClient();
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.client_id,
      client_secret: client.client_secret,
      refresh_token: acct.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const json = (await resp.json()) as { access_token?: string; expires_in?: number; error?: string };
  if (!resp.ok || !json.access_token) {
    if (json.error === 'invalid_grant') {
      throw new AccountError(
        `Account "${label}" needs re-authorizing (token revoked or expired). Run: node dist/auth.js add ${label}`,
      );
    }
    throw new AccountError(`Token refresh failed for "${label}": ${json.error ?? resp.status}`);
  }
  tokenCache.set(label, { token: json.access_token, expires: Date.now() + (json.expires_in ?? 3600) * 1000 });
  return json.access_token;
}

async function gget<T>(label: string, path: string, params: Record<string, string | string[]> = {}): Promise<T> {
  const url = new URL(`${API_BASE}/users/me/${path}`);
  for (const [k, v] of Object.entries(params)) {
    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, item);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetch(url, { headers: { authorization: `Bearer ${await accessToken(label)}` } });
    if (resp.status === 401 && attempt === 0) {
      tokenCache.delete(label);
      continue;
    }
    if ((resp.status === 429 || resp.status >= 500) && attempt === 0) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (!resp.ok) throw new AccountError(`Gmail API ${resp.status} for "${label}" on ${path}`);
    return (await resp.json()) as T;
  }
  throw new AccountError(`Gmail API request failed for "${label}" on ${path}`);
}

interface Header {
  name: string;
  value: string;
}
interface Part {
  mimeType?: string;
  filename?: string;
  headers?: Header[];
  body?: { data?: string; size?: number };
  parts?: Part[];
}
interface RawMessage {
  id: string;
  threadId: string;
  internalDate?: string;
  snippet?: string;
  labelIds?: string[];
  payload?: Part;
}

const header = (h: Header[] | undefined, name: string): string =>
  h?.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value ?? '';

export interface MessageSummary {
  account: string;
  id: string;
  threadId: string;
  date: string;
  from: string;
  subject: string;
  snippet: string;
  labels: string[];
  _ts: number;
}

function summarize(account: string, m: RawMessage): MessageSummary {
  const ts = Number(m.internalDate ?? 0);
  return {
    account,
    id: m.id,
    threadId: m.threadId,
    date: ts ? new Date(ts).toISOString() : header(m.payload?.headers, 'Date'),
    from: header(m.payload?.headers, 'From'),
    subject: header(m.payload?.headers, 'Subject'),
    snippet: decodeEntities(m.snippet ?? ''),
    labels: m.labelIds ?? [],
    _ts: ts,
  };
}

export async function searchAccount(label: string, query: string, max: number): Promise<MessageSummary[]> {
  const list = await gget<{ messages?: { id: string }[] }>(label, 'messages', {
    q: query,
    maxResults: String(max),
  });
  const ids = (list.messages ?? []).map((m) => m.id);
  const out: MessageSummary[] = [];
  for (let i = 0; i < ids.length; i += 10) {
    const batch = await Promise.all(
      ids.slice(i, i + 10).map((id) =>
        gget<RawMessage>(label, `messages/${id}`, {
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'Date'],
        }),
      ),
    );
    out.push(...batch.map((m) => summarize(label, m)));
  }
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const decodeB64 = (s: string) => Buffer.from(s, 'base64url').toString('utf8');

function walk(part: Part | undefined, acc: { plain: string[]; html: string[]; attachments: { filename: string; mimeType: string; size: number }[] }): void {
  if (!part) return;
  if (part.filename) {
    acc.attachments.push({ filename: part.filename, mimeType: part.mimeType ?? '', size: part.body?.size ?? 0 });
  } else if (part.body?.data) {
    if (part.mimeType === 'text/plain') acc.plain.push(decodeB64(part.body.data));
    else if (part.mimeType === 'text/html') acc.html.push(decodeB64(part.body.data));
  }
  for (const p of part.parts ?? []) walk(p, acc);
}

export interface FullMessage {
  account: string;
  id: string;
  threadId: string;
  date: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  labels: string[];
  body: string;
  attachments: { filename: string; mimeType: string; size: number }[];
}

function toFull(account: string, m: RawMessage): FullMessage {
  const acc = { plain: [] as string[], html: [] as string[], attachments: [] as { filename: string; mimeType: string; size: number }[] };
  walk(m.payload, acc);
  let body = acc.plain.length ? acc.plain.join('\n\n') : acc.html.map(htmlToText).join('\n\n');
  if (body.length > MAX_BODY_CHARS) {
    body = body.slice(0, MAX_BODY_CHARS) + `\n[truncated, ${body.length - MAX_BODY_CHARS} more characters]`;
  }
  const h = m.payload?.headers;
  const ts = Number(m.internalDate ?? 0);
  return {
    account,
    id: m.id,
    threadId: m.threadId,
    date: ts ? new Date(ts).toISOString() : header(h, 'Date'),
    from: header(h, 'From'),
    to: header(h, 'To'),
    cc: header(h, 'Cc'),
    subject: header(h, 'Subject'),
    labels: m.labelIds ?? [],
    body,
    attachments: acc.attachments,
  };
}

export async function getMessage(label: string, id: string): Promise<FullMessage> {
  return toFull(label, await gget<RawMessage>(label, `messages/${encodeURIComponent(id)}`, { format: 'full' }));
}

export async function getThread(label: string, id: string): Promise<{ messages: FullMessage[]; omitted: number }> {
  const t = await gget<{ messages?: RawMessage[] }>(label, `threads/${encodeURIComponent(id)}`, { format: 'full' });
  const all = t.messages ?? [];
  return {
    messages: all.slice(0, MAX_THREAD_MESSAGES).map((m) => toFull(label, m)),
    omitted: Math.max(0, all.length - MAX_THREAD_MESSAGES),
  };
}
