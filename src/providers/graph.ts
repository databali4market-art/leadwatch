import type { MailMessage, MailProvider, MailboxRef } from './types.js';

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
    });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`Graph token: ${j.error_description ?? r.status}`);
    this.tok = { v: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return this.tok.v;
  }
}

const SELECT = 'id,subject,from,replyTo,toRecipients,ccRecipients,receivedDateTime,sentDateTime,body';

/**
 * Delta dotaz na Doručenou (schránka intake) nebo Odeslanou (schránka agent).
 * Kurzor = deltaLink; při prvním běhu se čte jen pošta od okamžiku připojení.
 * K OVĚŘENÍ NA ŽIVÉM TENANTU: filtr receivedDateTime u složky Odeslaná, stránkování, limity (429).
 */
export class GraphProvider implements MailProvider {
  constructor(private auth: GraphAuth, private f: F = fetch, private base = 'https://graph.microsoft.com/v1.0') {}

  async fetchChanges(mb: MailboxRef) {
    const sent = mb.purpose === 'agent';
    let url = mb.cursor?.startsWith('http')
      ? mb.cursor
      : `${this.base}/users/${enc(mb.address)}/mailFolders/${sent ? 'sentitems' : 'inbox'}/messages/delta?$select=${SELECT}&$filter=receivedDateTime ge ${new Date().toISOString()}`;
    const messages: MailMessage[] = [];
    for (let page = 0; page < 200; page++) {
      const r = await this.f(url, { headers: { authorization: `Bearer ${await this.auth.token()}`, prefer: 'outlook.body-content-type="text", odata.maxpagesize=50' } });
      if (r.status === 429) throw new Error(`Graph 429, zkusit za ${r.headers.get('retry-after') ?? '?'} s`);
      const j: any = await r.json();
      if (!r.ok) throw new Error(`Graph ${r.status}: ${j.error?.message ?? ''}`);
      for (const m of j.value ?? []) {
        if (m['@removed']) continue;
        const addr = (x: any) => x?.emailAddress?.address?.toLowerCase();
        messages.push({
          id: m.id, folder: sent ? 'sent' : 'inbox', from: addr(m.from) ?? '', replyTo: addr(m.replyTo?.[0]),
          to: [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])].map(addr).filter(Boolean),
          subject: m.subject ?? '', body: m.body?.content ?? '', receivedAt: new Date(sent ? m.sentDateTime ?? m.receivedDateTime : m.receivedDateTime),
        });
      }
      if (j['@odata.nextLink']) { url = j['@odata.nextLink']; continue; }
      if (!j['@odata.deltaLink']) throw new Error('Graph: chybí deltaLink');
      return { messages, nextCursor: j['@odata.deltaLink'] as string };
    }
    throw new Error('Graph: příliš mnoho stránek');
  }
}
