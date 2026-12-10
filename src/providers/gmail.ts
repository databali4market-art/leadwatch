import { createSign } from 'node:crypto';
import type { MailMessage, MailProvider, MailboxRef } from './types.js';
import { ProviderError, parseRetryAfter } from './errors.js';
import { htmlToText } from '../domain/text.js';

type F = typeof fetch;
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export interface GoogleCreds {
  clientId?: string; clientSecret?: string;
  refreshTokens?: Record<string, string>;                 // režim OAuth (testování, osobní Gmail): adresa → refresh token
  serviceAccount?: { email: string; privateKey: string }; // režim domain-wide delegation (Workspace)
}

/** Přístupový token pro konkrétní schránku. */
export class GoogleTokens {
  private cache = new Map<string, { v: string; exp: number }>();
  constructor(private c: GoogleCreds, private f: F = fetch) {}
  async token(address: string): Promise<string> {
    const addr = address.toLowerCase();
    const hit = this.cache.get(addr);
    if (hit && hit.exp > Date.now() + 60_000) return hit.v;
    let body: URLSearchParams;
    const rt = this.c.refreshTokens?.[addr];
    if (rt) body = new URLSearchParams({ client_id: this.c.clientId!, client_secret: this.c.clientSecret!, refresh_token: rt, grant_type: 'refresh_token' });
    else if (this.c.serviceAccount) {
      const now = Math.floor(Date.now() / 1000);
      const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claim = b64u(JSON.stringify({ iss: this.c.serviceAccount.email, sub: addr, scope: 'https://www.googleapis.com/auth/gmail.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
      const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(this.c.serviceAccount.privateKey.replace(/\\n/g, '\n'));
      body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64u(sig)}` });
    } else throw new ProviderError(`Gmail: pro ${addr} není refresh token ani service account`);
    const r = await this.f('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(30_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new ProviderError(`Google token: ${j.error_description ?? j.error ?? r.status}`);
    this.cache.set(addr, { v: j.access_token, exp: Date.now() + j.expires_in * 1000 });
    return j.access_token;
  }
}

const emails = (s?: string) => (s?.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []).map((x) => x.toLowerCase());
const decode = (d?: string) => (d ? Buffer.from(d, 'base64url').toString('utf8') : '');

/** text/plain má přednost před HTML (chyba z prvního kola testů). Přílohy (filename) se přeskakují. */
export function extractBody(part: any): string {
  const plain: string[] = [], html: string[] = [];
  const walk = (p: any) => {
    if (p.filename) return;
    if (p.mimeType === 'text/plain' && p.body?.data) plain.push(decode(p.body.data));
    else if (p.mimeType === 'text/html' && p.body?.data) html.push(decode(p.body.data));
    (p.parts ?? []).forEach(walk);
  };
  walk(part);
  return plain.length ? plain.join('\n') : htmlToText(html.join('\n'));
}

const SENT_HEADERS = ['From', 'To', 'Cc', 'Bcc', 'Subject'].map((h) => `&metadataHeaders=${h}`).join('');

/**
 * Gmail API: historie změn (messageAdded) pro INBOX nebo SENT. Kurzor = historyId;
 * při prvním běhu se jen zapamatuje aktuální historyId (čte se od okamžiku připojení).
 * Když Google starý kurzor zahodí (404), obnova podle času poslední synchronizace s přesahem 1 h.
 * U Odeslaných se stahují jen hlavičky (format=metadata), obsah zpráv obchodníků se vůbec nečte.
 */
export class GmailProvider implements MailProvider {
  constructor(private tokens: GoogleTokens, private f: F = fetch, private base = 'https://gmail.googleapis.com/gmail/v1/users/me') {}

  private async get(token: string, path: string) {
    const r = await this.f(`${this.base}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    if (r.status === 429 || r.status === 503) {
      const ra = parseRetryAfter(r.headers.get('retry-after'));
      throw new ProviderError(`Gmail ${r.status}${ra != null ? `, zkusit za ${ra} s` : ''}`, ra ?? 60);
    }
    const j: any = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, j };
  }

  async fetchChanges(mb: MailboxRef) {
    const token = await this.tokens.token(mb.address);
    const label = mb.purpose === 'agent' ? 'SENT' : 'INBOX';
    const prof = await this.get(token, '/profile');
    if (!prof.ok) throw new ProviderError(`Gmail profile ${prof.status}`);
    if (!mb.cursor) return { messages: [], nextCursor: String(prof.j.historyId) };

    const ids = new Set<string>();
    let next = String(prof.j.historyId);
    let pageToken = '';
    for (let i = 0; i < 100; i++) {
      const h = await this.get(token, `/history?startHistoryId=${encodeURIComponent(mb.cursor)}&historyTypes=messageAdded&labelId=${label}&maxResults=100${pageToken}`);
      if (h.status === 404) { // kurzor vypršel → obnova seznamem zpráv (se stránkováním)
        ids.clear();
        const last = mb.last_sync_ok_at ? new Date(mb.last_sync_ok_at).getTime() : Date.now();
        const since = Math.floor((last - 3600_000) / 1000);
        let lp = '';
        for (let k = 0; k < 20; k++) {
          const l = await this.get(token, `/messages?labelIds=${label}&q=${encodeURIComponent(`after:${since}`)}&maxResults=100${lp}`);
          if (!l.ok) throw new ProviderError(`Gmail list ${l.status}`);
          (l.j.messages ?? []).forEach((m: any) => ids.add(m.id));
          if (!l.j.nextPageToken) break;
          lp = `&pageToken=${encodeURIComponent(l.j.nextPageToken)}`;
        }
        next = String(prof.j.historyId);
        break;
      }
      if (!h.ok) throw new ProviderError(`Gmail history ${h.status}`);
      for (const x of h.j.history ?? []) for (const a of x.messagesAdded ?? []) ids.add(a.message.id);
      if (h.j.historyId) next = String(h.j.historyId);
      if (!h.j.nextPageToken) break;
      pageToken = `&pageToken=${encodeURIComponent(h.j.nextPageToken)}`;
    }

    const messages: MailMessage[] = [];
    for (const id of ids) {
      const m = await this.get(token, label === 'SENT' ? `/messages/${id}?format=metadata${SENT_HEADERS}` : `/messages/${id}?format=full`);
      if (m.status === 404) continue; // mezitím smazána
      if (!m.ok) throw new ProviderError(`Gmail message ${m.status}`);
      if (!(m.j.labelIds ?? []).includes(label)) continue;
      const hd = (n: string) => m.j.payload?.headers?.find((x: any) => x.name.toLowerCase() === n)?.value as string | undefined;
      messages.push({
        id, folder: label === 'SENT' ? 'sent' : 'inbox', from: emails(hd('from'))[0] ?? '', replyTo: emails(hd('reply-to'))[0],
        to: [...emails(hd('to')), ...emails(hd('cc')), ...emails(hd('bcc'))], subject: hd('subject') ?? '',
        body: label === 'SENT' ? '' : extractBody(m.j.payload),
        receivedAt: new Date(Number(m.j.internalDate)),
      });
    }
    return { messages, nextCursor: next };
  }
}
