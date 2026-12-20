import type { Env } from '../env';
import { endpoints } from '../google';
import { ToolError } from '../modules/types';
import type { Account } from './store';
import { decodeEntities, htmlToText } from './text';

export const MAX_BODY_CHARS = 20_000;
export const MAX_THREAD_MESSAGES = 20;
/** Shorter in a thread, to stay within the hub's processing time and not flood the conversation. */
export const MAX_THREAD_BODY_CHARS = 5_000;
/** HTML is mostly markup, so read well past the body limit, but not without end. */
const HTML_PER_BODY_CHAR = 15;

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

// Access tokens last an hour. Keyed by refresh token, so a removed or re-added account never reuses one.
const tokens = new Map<string, { token: string; expires: number }>();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const retryable = (status: number) => status === 429 || status >= 500;

/** One connected account. */
export class Gmail {
  constructor(
    private readonly env: Env,
    private readonly label: string,
    private readonly account: Account,
  ) {}

  private async accessToken(): Promise<string> {
    const { refreshToken } = this.account;
    const cached = tokens.get(refreshToken);
    if (cached && cached.expires > Date.now() + 30_000) return cached.token;
    const resp = await fetch(endpoints(this.env).token, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.env.GOOGLE_CLIENT_ID,
        client_secret: this.env.GOOGLE_CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const json = (await resp.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!resp.ok || !json.access_token) {
      throw new ToolError(
        json.error === 'invalid_grant'
          ? `Google no longer accepts the hub's access to "${this.label}". Add it again, with the same name, on the hub's /accounts page.`
          : `Could not get access to "${this.label}" from Google: ${json.error ?? resp.status}`,
      );
    }
    tokens.set(refreshToken, { token: json.access_token, expires: Date.now() + (json.expires_in ?? 3600) * 1000 });
    return json.access_token;
  }

  /** Sends a request with one retry: at once for a stale token, after a pause when Google is busy. */
  private async send(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = { ...init.headers, authorization: `Bearer ${await this.accessToken()}` };
      const resp = await fetch(url, { ...init, headers });
      if (resp.ok) return resp;
      await resp.body?.cancel();
      if (attempt === 0 && resp.status === 401) tokens.delete(this.account.refreshToken);
      else if (attempt === 0 && retryable(resp.status)) await pause(1000);
      else if (resp.status === 404) throw new ToolError(`Not found in "${this.label}". Check the id and the account.`);
      else throw new ToolError(`Gmail answered ${resp.status} for "${this.label}".`);
    }
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = `${endpoints(this.env).gmail}/gmail/v1/users/me/${path}?${new URLSearchParams(params)}`;
    return (await this.send(url)).json();
  }

  /** Many GETs in one request. Cloudflare's free plan allows 50 outgoing requests per call, shared by all accounts. */
  private async getBatch<T>(paths: string[]): Promise<(T | undefined)[]> {
    const results: (T | undefined)[] = paths.map(() => undefined);
    let todo = paths.map((_, i) => i);
    for (let attempt = 0; todo.length && attempt < 2; attempt++) {
      if (attempt) await pause(1000);
      const boundary = `hub_${crypto.randomUUID()}`;
      const parts = todo.map(
        (i) =>
          `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <${i}>\r\n\r\nGET /gmail/v1/users/me/${paths[i]}\r\n\r\n`,
      );
      const resp = await this.send(`${endpoints(this.env).gmail}/batch/gmail/v1`, {
        method: 'POST',
        headers: { 'content-type': `multipart/mixed; boundary=${boundary}` },
        body: `${parts.join('')}--${boundary}--\r\n`,
      });
      const busy: number[] = [];
      for (const part of parseBatch(resp.headers.get('content-type') ?? '', await resp.text())) {
        if (part.status === 200) results[part.index] = JSON.parse(part.body) as T;
        else if (retryable(part.status)) busy.push(part.index);
      }
      todo = busy;
    }
    return results;
  }

  async search(query: string, max: number): Promise<{ messages: MessageSummary[]; missing: number }> {
    const list = await this.get<{ messages?: { id: string }[] }>('messages', { q: query, maxResults: String(max) });
    const ids = (list.messages ?? []).map((m) => m.id);
    const fields = 'format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date';
    const found = await this.getBatch<RawMessage>(ids.map((id) => `messages/${encodeURIComponent(id)}?${fields}`));
    const messages = found.filter((m) => m !== undefined).map((m) => summarize(this.label, m));
    return { messages, missing: ids.length - messages.length };
  }

  async message(id: string): Promise<FullMessage> {
    return toFull(this.label, await this.get<RawMessage>(`messages/${encodeURIComponent(id)}`, { format: 'full' }), MAX_BODY_CHARS);
  }

  async thread(id: string): Promise<{ omitted: number; messages: FullMessage[] }> {
    const t = await this.get<{ messages?: RawMessage[] }>(`threads/${encodeURIComponent(id)}`, { format: 'full' });
    const all = t.messages ?? [];
    // Keep the newest: the end of a long conversation is usually the part that matters.
    const kept = all.slice(-MAX_THREAD_MESSAGES);
    return { omitted: all.length - kept.length, messages: kept.map((m) => toFull(this.label, m, MAX_THREAD_BODY_CHARS)) };
  }
}

function parseBatch(contentType: string, text: string): { index: number; status: number; body: string }[] {
  const boundary = /boundary="?([^";]+)"?/.exec(contentType)?.[1];
  if (!boundary) throw new Error('Gmail batch response has no boundary');
  return text.split(`--${boundary}`).flatMap((part) => {
    // Part headers, then the inner response's status line and headers, then its body.
    const [outer = '', inner = '', ...rest] = part.split('\r\n\r\n');
    const index = /Content-ID:\s*<response-(\d+)>/i.exec(outer)?.[1];
    const status = /^HTTP\/\S+ (\d{3})/.exec(inner)?.[1];
    return index && status ? [{ index: Number(index), status: Number(status), body: rest.join('\r\n\r\n') }] : [];
  });
}

const header = (m: RawMessage, name: string): string =>
  m.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
const isoDate = (m: RawMessage) => (m.internalDate ? new Date(Number(m.internalDate)).toISOString() : header(m, 'date'));

export interface MessageSummary {
  account: string;
  id: string;
  threadId: string;
  date: string;
  from: string;
  subject: string;
  snippet: string;
  labels: string[];
}

const summarize = (account: string, m: RawMessage): MessageSummary => ({
  account,
  id: m.id,
  threadId: m.threadId,
  date: isoDate(m),
  from: header(m, 'from'),
  subject: header(m, 'subject'),
  snippet: decodeEntities(m.snippet ?? ''),
  labels: m.labelIds ?? [],
});

interface Attachment {
  filename: string;
  mimeType: string;
  size: number;
}
export interface FullMessage extends Omit<MessageSummary, 'snippet'> {
  to: string;
  cc: string;
  body: string;
  attachments: Attachment[];
}

/** Decodes enough base64 for at least `max` characters, so a huge email costs no more than a large one. */
const decode = (data: string, max: number) => Buffer.from(data.slice(0, max * 4), 'base64url').toString('utf8');

function toFull(account: string, m: RawMessage, limit: number): FullMessage {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: Attachment[] = [];
  const walk = (part: Part | undefined): void => {
    if (!part) return;
    if (part.filename) {
      attachments.push({ filename: part.filename, mimeType: part.mimeType ?? '', size: part.body?.size ?? 0 });
    } else if (part.body?.data) {
      if (part.mimeType === 'text/plain') plain.push(decode(part.body.data, limit + 1));
      else if (part.mimeType === 'text/html') html.push(part.body.data);
    }
    part.parts?.forEach(walk);
  };
  walk(m.payload);
  let body = plain.join('\n\n').trim();
  let cut = false;
  if (!body) {
    const max = limit * HTML_PER_BODY_CHAR;
    cut = html.some((h) => h.length > max);
    body = html.map((h) => htmlToText(Buffer.from(h.slice(0, max), 'base64url').toString('utf8'), limit)).join('\n\n');
  }
  if (cut || body.length > limit) body = `${body.slice(0, limit)}\n[cut off here: the message may be longer]`;
  const { snippet: _, ...summary } = summarize(account, m);
  return { ...summary, to: header(m, 'to'), cc: header(m, 'cc'), body, attachments };
}
