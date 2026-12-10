import type { MailMessage, MailProvider, MailboxRef } from './types.js';
import { ProviderError, parseRetryAfter } from './errors.js';

type F = typeof fetch;
const enc = encodeURIComponent;

/** Microsoft Graph: aplikační oprávnění (client credentials). Žádné tokeny uživatelů se neukládají. */
export class GraphAuth {
  private tok?: { v: string; exp: number };
  constructor(private o: { tenantId: string; clientId: string; clientSecret: string }, private f: F = fetch) {}
  async token(): Promise<string> {
    if (this.tok && this.tok.exp > Date.now() + 60_000) return this.tok.v;
    const r = await this.f(`https://login.microsoftonline.com/${enc(this.o.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.o.clientId, client_secret: this.o.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
      signal: AbortSignal.timeout(30_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new ProviderError(`Graph token: ${j.error_description ?? r.status}`);
    this.tok = { v: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return this.tok.v;
  }
}

// Doručená: včetně těla (parsování formuláře). Odeslaná: jen metadata, obsah se vůbec nestahuje (soukromí obchodníků).
const SELECT_INBOX = 'id,subject,from,replyTo,toRecipients,ccRecipients,receivedDateTime,body';
const SELECT_SENT = 'id,subject,from,toRecipients,ccRecipients,bccRecipients,sentDateTime,receivedDateTime';
const OVERLAP_MS = 3600_000;

/**
 * Delta dotaz na Doručenou (schránka intake) nebo Odeslanou (schránka agent).
 * Kurzor = deltaLink; při prvním běhu se čte jen pošta od okamžiku připojení.
 * Vypršený kurzor (410 Gone) → nový delta dotaz od poslední úspěšné synchronizace s přesahem 1 h (duplicity se zahodí).
 * K OVĚŘENÍ NA ŽIVÉM TENANTU: filtr receivedDateTime u složky Odeslaná, stránkování, limity (429).
 */
export class GraphProvider implements MailProvider {
  constructor(private auth: GraphAuth, private f: F = fetch, private base = 'https://graph.microsoft.com/v1.0') {}

  private initialUrl(mb: MailboxRef, since: Date) {
    const sent = mb.purpose === 'agent';
    return `${this.base}/users/${enc(mb.address)}/mailFolders/${sent ? 'sentitems' : 'inbox'}/messages/delta?$select=${sent ? SELECT_SENT : SELECT_INBOX}&$filter=receivedDateTime ge ${since.toISOString()}`;
  }

  async fetchChanges(mb: MailboxRef) {
    const sent = mb.purpose === 'agent';
    let url = mb.cursor?.startsWith('http') ? mb.cursor : this.initialUrl(mb, new Date());
    let resynced = false;
    const messages: MailMessage[] = [];
    for (let page = 0; page < 200; page++) {
      const r = await this.f(url, {
        headers: { authorization: `Bearer ${await this.auth.token()}`, prefer: 'outlook.body-content-type="text", odata.maxpagesize=50' },
        signal: AbortSignal.timeout(60_000),
      });
      if (r.status === 429 || r.status === 503 || r.status === 504) {
        const ra = parseRetryAfter(r.headers.get('retry-after'));
        throw new ProviderError(`Graph ${r.status}${ra != null ? `, zkusit za ${ra} s` : ''}`, ra);
      }
      if (r.status === 410 && !resynced) { // delta token vypršel (syncStateNotFound / resyncRequired)
        resynced = true;
        messages.length = 0;
        const last = mb.last_sync_ok_at ? new Date(mb.last_sync_ok_at).getTime() : Date.now();
        url = this.initialUrl(mb, new Date(last - OVERLAP_MS));
        continue;
      }
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) throw new ProviderError(`Graph ${r.status}: ${j.error?.message ?? ''}`);
      for (const m of j.value ?? []) {
        if (m['@removed']) continue;
        const addr = (x: any) => x?.emailAddress?.address?.toLowerCase();
        messages.push({
          id: m.id, folder: sent ? 'sent' : 'inbox', from: addr(m.from) ?? '', replyTo: addr(m.replyTo?.[0]),
          to: [...(m.toRecipients ?? []), ...(m.ccRecipients ?? []), ...(m.bccRecipients ?? [])].map(addr).filter(Boolean),
          subject: m.subject ?? '', body: sent ? '' : m.body?.content ?? '',
          receivedAt: new Date(sent ? m.sentDateTime ?? m.receivedDateTime : m.receivedDateTime),
        });
      }
      if (j['@odata.nextLink']) { url = j['@odata.nextLink']; continue; }
      if (!j['@odata.deltaLink']) throw new ProviderError('Graph: chybí deltaLink');
      return { messages, nextCursor: j['@odata.deltaLink'] as string };
    }
    throw new ProviderError('Graph: příliš mnoho stránek');
  }
}
