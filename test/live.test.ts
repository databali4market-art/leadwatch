import { describe, it, expect } from 'vitest';
import { GraphAuth, GraphProvider } from '../src/providers/graph.js';
import { GmailProvider, GoogleTokens, extractBody } from '../src/providers/gmail.js';
import { sign, verify, startLogin, finishLogin, type AuthConfig } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/server.js';
import { Db } from '../src/db.js';
import { FixedClock } from '../src/clock.js';
import { ingestMessage } from '../src/domain/ingest.js';
import { T0 } from './helpers.js';

const json = (b: any, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: h });
/** Mock fetch: odpovědi podle podřetězce URL; zaznamenává volání. */
function mock(routes: Record<string, (url: string, init?: any) => Response>) {
  const calls: { url: string; init?: any }[] = [];
  const f = (async (u: any, init?: any) => {
    const url = String(u); calls.push({ url, init });
    for (const [k, fn] of Object.entries(routes)) if (url.includes(k)) return fn(url, init);
    return json({ error: 'nemockováno ' + url }, 500);
  }) as typeof fetch;
  return { f, calls };
}
const tokenRoute = { 'oauth2/v2.0/token': () => json({ access_token: 'T', expires_in: 3600 }) };
const mb = (o: any = {}) => ({ id: 'm', tenant_id: 't1', address: 'Poptavky@Firma.cz', purpose: 'intake' as const, user_id: null, cursor: null, ...o });

describe('Graph provider', () => {
  it('první běh filtruje od připojení, stránkuje, přeskočí smazané, vrací deltaLink', async () => {
    let n = 0;
    const m = mock({ ...tokenRoute, '/messages/delta': (url) => n++ === 0
      ? json({ value: [{ id: 'a', subject: 'S', from: { emailAddress: { address: 'Web@x.cz' } }, replyTo: [{ emailAddress: { address: 'Jan@x.cz' } }], toRecipients: [], body: { content: 'Jméno: Jan' }, receivedDateTime: '2026-06-09T07:00:00Z' }, { id: 'gone', '@removed': {} }], '@odata.nextLink': 'https://graph.microsoft.com/next' })
      : json({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=1' }), '/next': () => json({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=1' }) });
    const p = new GraphProvider(new GraphAuth({ tenantId: 't', clientId: 'c', clientSecret: 's' }, m.f), m.f);
    const r = await p.fetchChanges(mb());
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]).toMatchObject({ id: 'a', folder: 'inbox', from: 'web@x.cz', replyTo: 'jan@x.cz', body: 'Jméno: Jan' });
    expect(r.nextCursor).toBe('https://graph.microsoft.com/delta?token=1');
    expect(m.calls.find((c) => c.url.includes('/delta?$select'))!.url).toContain('/mailFolders/inbox/');
    expect(m.calls.find((c) => c.url.includes('/delta?$select'))!.url).toContain('$filter=receivedDateTime ge');
  });
  it('schránka agent čte Odeslané; další běh jde z kurzoru; 429 vyvolá chybu', async () => {
    const m = mock({ ...tokenRoute, '/mailFolders/sentitems/': () => json({ value: [{ id: 's1', toRecipients: [{ emailAddress: { address: 'Zakaznik@x.cz' } }], sentDateTime: '2026-06-09T07:12:00Z', body: { content: 'x' } }], '@odata.deltaLink': 'https://graph.microsoft.com/d2' }) });
    const p = new GraphProvider(new GraphAuth({ tenantId: 't', clientId: 'c', clientSecret: 's' }, m.f), m.f);
    const r = await p.fetchChanges(mb({ purpose: 'agent' }));
    expect(r.messages[0]).toMatchObject({ folder: 'sent', to: ['zakaznik@x.cz'] });
    const m2 = mock({ ...tokenRoute, 'graph.microsoft.com/d2': () => json({}, 429, { 'retry-after': '7' }) });
    const p2 = new GraphProvider(new GraphAuth({ tenantId: 't', clientId: 'c', clientSecret: 's' }, m2.f), m2.f);
    await expect(p2.fetchChanges(mb({ cursor: 'https://graph.microsoft.com/d2' }))).rejects.toThrow(/429.*7/);
  });
});

const b64 = (s: string) => Buffer.from(s).toString('base64url');
describe('Gmail provider', () => {
  const tokens = (f: typeof fetch) => new GoogleTokens({ clientId: 'c', clientSecret: 's', refreshTokens: { 'poptavky@firma.cz': 'R' } }, f);
  const base = { 'oauth2.googleapis.com/token': () => json({ access_token: 'T', expires_in: 3600 }), '/profile': () => json({ historyId: '500' }) };
  it('první běh jen zapamatuje historyId (čte se od připojení)', async () => {
    const m = mock(base);
    const r = await new GmailProvider(tokens(m.f), m.f).fetchChanges(mb());
    expect(r).toEqual({ messages: [], nextCursor: '500' });
  });
  it('historie → zprávy; text/plain má přednost před HTML; kurzor se posune', async () => {
    const msg = { labelIds: ['INBOX'], internalDate: '1780000000000', payload: { headers: [{ name: 'From', value: 'Web <web@x.cz>' }, { name: 'Reply-To', value: 'jan@x.cz' }, { name: 'Subject', value: 'Poptávka' }],
      mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/html', body: { data: b64('<p>HTML</p>') } }, { mimeType: 'text/plain', body: { data: b64('Jméno: Jan') } }] } };
    const m = mock({ ...base, '/history': () => json({ history: [{ messagesAdded: [{ message: { id: 'g1' } }] }, { messagesAdded: [{ message: { id: 'g1' } }] }], historyId: '510' }), '/messages/g1': () => json(msg) });
    const r = await new GmailProvider(tokens(m.f), m.f).fetchChanges(mb({ cursor: '400' }));
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]).toMatchObject({ id: 'g1', from: 'web@x.cz', replyTo: 'jan@x.cz', body: 'Jméno: Jan', folder: 'inbox' });
    expect(r.nextCursor).toBe('510');
  });
  it('404 na historii → obnova seznamem zpráv', async () => {
    const m = mock({ ...base, '/history': () => json({}, 404), '/messages?labelIds': () => json({ messages: [{ id: 'g9' }] }),
      '/messages/g9': () => json({ labelIds: ['SENT'], internalDate: '1780000000000', payload: { headers: [{ name: 'To', value: 'Z <z@x.cz>' }], mimeType: 'text/plain', body: { data: b64('x') } } }) });
    const r = await new GmailProvider(tokens(m.f), m.f).fetchChanges(mb({ cursor: '1', purpose: 'agent' }));
    expect(r.messages[0]).toMatchObject({ folder: 'sent', to: ['z@x.cz'] });
    expect(r.nextCursor).toBe('500');
  });
  it('extractBody: jen HTML se zbaví značek', () => expect(extractBody({ mimeType: 'text/html', body: { data: b64('<p>Ahoj<br>světe</p>') } })).toBe('Ahoj\nsvěte'));
});

describe('přihlášení', () => {
  const cfg: AuthConfig = { secret: 's3cret-s3cret-s3cret', baseUrl: 'https://app.example', providers: [{ id: 'google', label: 'Google', authorize: 'https://a', token: 'https://oauth/token', clientId: 'cid', clientSecret: 'sec' }] };
  it('podpis session: platný projde, pozměněný a prošlý ne', () => {
    const v = sign(cfg.secret, { u: 'me', exp: Math.floor(Date.now() / 1000) + 60 });
    expect(verify(cfg.secret, v)).toMatchObject({ u: 'me' });
    expect(verify(cfg.secret, v.replace(/.$/, 'x'))).toBeNull();
    expect(verify('jiny-klic-jiny-klic', v)).toBeNull();
    expect(verify(cfg.secret, sign(cfg.secret, { u: 'me', exp: 1 }))).toBeNull();
  });
  const idToken = (c: object) => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
  async function flow(claims: (nonce: string) => object) {
    const l = startLogin(cfg, 'google')!;
    const flowC = verify<any>(cfg.secret, l.cookie)!;
    const m = mock({ 'oauth/token': () => json({ id_token: idToken(claims(flowC.nonce)) }) });
    return finishLogin(cfg, l.cookie, { code: 'c', state: flowC.state }, m.f);
  }
  const ok = (nonce: string) => ({ iss: 'https://accounts.google.com', aud: 'cid', exp: Date.now() / 1000 + 60, nonce, email: 'Ja@Example.com', email_verified: true });
  it('správný id_token vrátí e-mail malými písmeny', async () => expect(await flow(ok)).toBe('ja@example.com'));
  it('špatný nonce, audience, neověřený e-mail se odmítnou', async () => {
    await expect(flow((n) => ({ ...ok(n), nonce: 'jiny' }))).rejects.toThrow();
    await expect(flow((n) => ({ ...ok(n), aud: 'cizi' }))).rejects.toThrow();
    await expect(flow((n) => ({ ...ok(n), email_verified: false }))).rejects.toThrow();
  });
  it('špatný state se odmítne', async () => {
    const l = startLogin(cfg, 'google')!;
    await expect(finishLogin(cfg, l.cookie, { code: 'c', state: 'x' })).rejects.toThrow();
  });
});

describe('ostrý režim serveru + konfigurace', () => {
  const conf = {
    tenant: { id: 't1', name: 'Firma' },
    users: [{ id: 'me', name: 'Já', email: 'Ja@Example.com', role: 'owner' }, { id: 'k', name: 'Kolega', email: 'k@example.com', role: 'agent', managerId: 'me' }],
    slaPolicies: [{ id: 'sla1', name: 'V', steps: [{ afterMin: 30, target: 'owner' }] }],
    routingRules: [{ id: 'r1', priority: 1, name: 'vše', assigneeIds: ['k'], policyId: 'sla1' }],
    mailboxes: [{ id: 'mb1', provider: 'gmail', address: 'Poptavky@Firma.cz', purpose: 'intake' }],
    intakeSources: [{ id: 'web', name: 'Web', token: 'tajny-token-1234567890' }],
  };
  it('loadConfig je idempotentní a nepřepíše kurzor schránky', async () => {
    const db = await Db.open();
    await loadConfig(db, conf);
    await db.query(`UPDATE mailboxes SET cursor='42'`);
    await loadConfig(db, conf);
    expect((await db.query(`SELECT cursor, address FROM mailboxes`))[0]).toEqual({ cursor: '42', address: 'poptavky@firma.cz' });
    expect((await db.query(`SELECT manager_id FROM users WHERE id='k'`))[0].manager_id).toBe('me');
  });
  it('loadConfig odmítne krátký token webhooku', async () => {
    await expect(loadConfig(await Db.open(), { ...conf, intakeSources: [{ id: 'w', name: 'W', token: 'kratky' }] })).rejects.toThrow();
  });
  it('s přihlášením: hlavička x-user-id se ignoruje, platná cookie funguje, webhook zůstává tokenový', async () => {
    const db = await Db.open(); await loadConfig(db, conf);
    const auth: AuthConfig = { secret: 'k'.repeat(24), baseUrl: 'https://app.example', providers: [] };
    const app = buildApp({ db, clock: new FixedClock(T0), auth });
    expect((await app.inject({ url: '/api/leads', headers: { 'x-user-id': 'me' } })).statusCode).toBe(403);
    const cookie = `lw_session=${encodeURIComponent(sign(auth.secret, { u: 'me', exp: Math.floor(Date.now() / 1000) + 60 }))}`;
    const r = await app.inject({ url: '/api/me', headers: { cookie } });
    expect(r.json()).toMatchObject({ mode: 'session', me: { id: 'me' } });
    const w = await app.inject({ method: 'POST', url: '/ingest/tajny-token-1234567890', payload: { submissionId: '1', email: 'z@x.cz', name: 'Z' } });
    expect(w.json().result).toBe('created');
    expect((await app.inject({ url: '/api/leads', headers: { cookie } })).json()).toHaveLength(1);
  });
  it('celý řetěz: zpráva z Gmailu → lead u kolegy', async () => {
    const db = await Db.open(); await loadConfig(db, conf);
    const [box] = await db.query(`SELECT * FROM mailboxes`);
    await db.tx((q) => ingestMessage(q, T0, box, { id: 'x', folder: 'inbox', from: 'web@firma.cz', replyTo: 'z@x.cz', to: [], subject: 'Dotaz', body: 'Jméno: Zdeněk\nZpráva: Ahoj', receivedAt: T0 }));
    expect((await db.query(`SELECT owner_id, contact_email FROM leads`))[0]).toEqual({ owner_id: 'k', contact_email: 'z@x.cz' });
  });
});
