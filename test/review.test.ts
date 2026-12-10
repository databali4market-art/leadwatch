/** Testy k opravám z 3. kola revize (viz REVIEW.md, kap. 1b). */
import { describe, it, expect } from 'vitest';
import { setup, T0 } from './helpers.js';
import { Db } from '../src/db.js';
import { FixedClock } from '../src/clock.js';
import { loadConfig, formatConfigError, ConfigSchema } from '../src/config.js';
import { buildApp } from '../src/server.js';
import { deliver, MemoryNotifier } from '../src/domain/notifier.js';
import { checkHealth } from '../src/domain/escalation.js';
import { GraphAuth, GraphProvider } from '../src/providers/graph.js';
import { GmailProvider, GoogleTokens } from '../src/providers/gmail.js';
import { providersFromEnv, sign, type AuthConfig } from '../src/auth.js';

const as = (u: string) => ({ 'x-user-id': u });
const json = (b: any, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: h });

const conf = () => ({
  tenant: { id: 't1', name: 'Firma' },
  users: [
    { id: 'boss', name: 'Šéf', email: 'boss@firma.cz', role: 'owner' },
    { id: 'mgr', name: 'Vedoucí', email: 'mgr@firma.cz', role: 'manager' },
    { id: 'a1', name: 'Anna', email: 'anna@firma.cz', role: 'agent', managerId: 'mgr' },
    { id: 'a2', name: 'Bohouš', email: 'bohous@firma.cz', role: 'agent', managerId: 'mgr' },
  ],
  slaPolicies: [{ id: 'sla1', name: 'V', always: true, steps: [{ afterMin: 30, target: 'owner' }, { afterMin: 60, target: 'manager' }] }],
  routingRules: [
    { id: 'r1', priority: 1, name: 'Servis', contains: ['servis'], assigneeIds: ['a2'], policyId: 'sla1' },
    { id: 'r2', priority: 2, name: 'Vše', assigneeIds: ['a1'], policyId: 'sla1' },
  ],
  mailboxes: [{ id: 'mb1', provider: 'gmail', address: 'poptavky@firma.cz', purpose: 'intake' }],
  intakeSources: [{ id: 'web', name: 'Web', token: 'tajny-token-1234567890' }, { id: 'old', name: 'Starý web', token: 'stary-token-1234567890' }],
  webhooks: [{ id: 'crm', url: 'https://crm.example/hook' }],
});

describe('konfigurace: odebrané položky přestanou platit', () => {
  it('odebraný uživatel se nepřihlásí, nedostává poptávky ani upozornění; odebrané pravidlo, token a webhook přestanou platit', async () => {
    const db = await Db.open();
    const clock = new FixedClock(T0);
    await loadConfig(db, conf());
    const app = buildApp({ db, clock, devAuth: true });
    await app.inject({ method: 'POST', url: '/ingest/tajny-token-1234567890', payload: { submissionId: '1', email: 'z@x.cz', name: 'Z', subject: 'servis' } });
    expect((await db.query(`SELECT owner_id FROM leads`))[0].owner_id).toBe('a2');
    expect((await db.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id='a2' AND status='pending'`))[0].n).toBe(1);

    const c = conf();
    c.users = c.users.filter((u) => u.id !== 'a2');
    c.routingRules = c.routingRules.filter((r) => r.id !== 'r1');
    c.intakeSources = c.intakeSources.filter((s) => s.id !== 'old');
    c.webhooks = [];
    await loadConfig(db, c);

    expect((await app.inject({ url: '/api/leads', headers: as('a2') })).statusCode).toBe(403);
    expect((await db.query(`SELECT status FROM notifications WHERE user_id='a2'`))[0].status).toBe('skipped');
    expect((await app.inject({ method: 'POST', url: '/ingest/stary-token-1234567890', payload: { submissionId: '2', email: 'y@x.cz' } })).statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/ingest/tajny-token-1234567890', payload: { submissionId: '3', email: 'w@x.cz', name: 'W', subject: 'servis' } });
    expect((await db.query(`SELECT owner_id FROM leads WHERE contact_email='w@x.cz'`))[0].owner_id).toBe('a1'); // pravidlo „Servis" už neplatí
    expect((await db.query(`SELECT count(*)::int AS n FROM webhook_endpoints`))[0].n).toBe(0);
    // přeřadit na deaktivovaného nejde
    const id = (await db.query(`SELECT id FROM leads WHERE contact_email='w@x.cz'`))[0].id;
    expect((await app.inject({ method: 'POST', url: `/api/leads/${id}/assign`, headers: as('mgr'), payload: { userId: 'a2' } })).statusCode).toBe(404);
  });

  it('eskalace na deaktivovaného řešitele jde jeho vedoucímu', async () => {
    const db = await Db.open();
    await loadConfig(db, conf());
    const app = buildApp({ db, clock: new FixedClock(T0), devAuth: true });
    await app.inject({ method: 'POST', url: '/ingest/tajny-token-1234567890', payload: { submissionId: '1', email: 'z@x.cz', name: 'Z' } });
    const c = conf(); c.users = c.users.filter((u) => u.id !== 'a1'); c.routingRules = []; await loadConfig(db, c);
    const { runEscalations } = await import('../src/domain/escalation.js');
    await runEscalations(db, new Date(+T0 + 31 * 60_000));
    const ev = await db.query(`SELECT data FROM lead_events WHERE type='escalated'`);
    expect(ev[0].data.notified).toEqual(['mgr']);
  });

  it('změna adresy schránky vynuluje kurzor, odebraná schránka se přestane číst', async () => {
    const db = await Db.open();
    await loadConfig(db, conf());
    await db.query(`UPDATE mailboxes SET cursor='42'`);
    const c = conf(); c.mailboxes[0].address = 'jina@firma.cz'; await loadConfig(db, c);
    expect((await db.query(`SELECT cursor FROM mailboxes`))[0].cursor).toBeNull();
    c.mailboxes = []; await loadConfig(db, c);
    expect((await db.query(`SELECT active FROM mailboxes`))[0].active).toBe(false);
  });

  it('kontrola vazeb a čitelná chyba: neznámý řešitel, politika, chybějící owner, klesající kroky', () => {
    const c: any = conf();
    c.routingRules[0].assigneeIds = ['nikdo'];
    c.routingRules[1].policyId = 'neni';
    c.users = c.users.map((u: any) => ({ ...u, role: u.role === 'owner' ? 'manager' : u.role }));
    c.slaPolicies[0].steps = [{ afterMin: 60, target: 'owner' }, { afterMin: 30, target: 'manager' }];
    const r = ConfigSchema.safeParse(c);
    expect(r.success).toBe(false);
    const msg = formatConfigError(r.error);
    expect(msg).toContain('routingRules.0.assigneeIds.0');
    expect(msg).toContain('neznámá SLA politika');
    expect(msg).toContain('owner');
    expect(msg).toContain('rostoucí');
  });
});

describe('opravy chování', () => {
  it('schránka, která se nikdy nesynchronizovala, vyvolá alarm (dřív tiše nic)', async () => {
    const s = await setup();
    await s.db.query(`UPDATE mailboxes SET created_at=$1`, [T0]);
    expect(await checkHealth(s.db, new Date(+T0 + 16 * 60_000))).toBe(3);
    expect(await checkHealth(s.db, new Date(+T0 + 17 * 60_000))).toBe(0); // znovu až za 6 h
    const [n] = await s.db.query(`SELECT body FROM notifications WHERE kind='health' LIMIT 1`);
    expect(n.body).toContain('ani jednou');
  });

  it('zápis telefonátu u uzavřené poptávky ji znovu neotevře', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    s.form(); await s.run();
    const id = (await s.leads())[0].id;
    await app.inject({ method: 'POST', url: `/api/leads/${id}/close`, headers: as('adam'), payload: { outcome: 'won' } });
    expect((await app.inject({ method: 'POST', url: `/api/leads/${id}/respond`, headers: as('adam'), payload: { channel: 'phone' } })).statusCode).toBe(200);
    expect((await s.leads())[0].status).toBe('won');
  });

  it('zákazník píše znovu, než mu někdo odpověděl → žádná duplicitní poptávka, jen záznam v historii', async () => {
    const s = await setup();
    s.provider.push('poptavky@novak-auto.example', { id: 'c1', folder: 'inbox', from: 'jan@example.com', to: [], subject: 'Nové vozy', body: 'Jméno: Jan\nE-mail: jan@example.com', receivedAt: s.clock.now() });
    await s.run();
    s.clock.advance(5);
    s.provider.push('poptavky@novak-auto.example', { id: 'c2', folder: 'inbox', from: 'Jan@Example.com', to: [], subject: 'Urgence', body: 'Ozve se někdo?', receivedAt: s.clock.now() });
    await s.run();
    const ls = await s.leads();
    expect(ls).toHaveLength(1);
    expect((await s.db.query(`SELECT type FROM lead_events WHERE lead_id=$1`, [ls[0].id])).map((e) => e.type)).toContain('customer_message');
  });

  it('přeposlání kolegovi lhůtu nezastaví, ale zapíše se do historie', async () => {
    const s = await setup();
    s.form({ subject: 'Poptávka: nové vozy' }); await s.run();
    s.provider.push('adam@novak-auto.example', { id: 'f1', folder: 'sent', from: 'adam@novak-auto.example', to: ['eva@novak-auto.example'], subject: 'FW: Poptávka: nové vozy', body: '', receivedAt: s.clock.now() });
    await s.run();
    const [l] = await s.leads();
    expect(l.status).toBe('new');
    expect((await s.db.query(`SELECT type, data FROM lead_events WHERE type='forwarded'`))[0].data.to).toEqual(['eva']);
  });

  it('směrování nebere v úvahu jméno zákazníka (pravidlo „nov" nechytí paní Novákovou se servisem)', async () => {
    const s = await setup();
    s.form({ subject: 'Servis', body: 'Jméno: Petra Nováková\nE-mail: petra.novakova@example.com\nZpráva: Potřebuji termín.' });
    await s.run();
    expect((await s.leads())[0].owner_id).toBe('eva');
  });

  it('HTML formulář z e-mailu se rozpozná', async () => {
    const s = await setup();
    s.form({ body: '<html><body><table><tr><td>Jméno:</td><td>Karel Č.</td></tr><tr><td>E-mail:</td><td>karel@example.com</td></tr></table><p>nové vozy</p></body></html>' });
    await s.run();
    expect((await s.leads())[0]).toMatchObject({ contact_name: 'Karel Č.', contact_email: 'karel@example.com', parse_status: 'ok' });
  });

  it('dva souběžné průchody outboxu neodešlou upozornění dvakrát', async () => {
    const s = await setup();
    s.form(); s.form({ email: 'b@example.com' }); await s.db.query(`SELECT 1`);
    const { syncMailbox } = await import('../src/domain/ingest.js');
    const [mb] = await s.db.query(`SELECT * FROM mailboxes WHERE id='mb-intake'`);
    await syncMailbox(s.db, s.provider, T0, mb);
    const n = new MemoryNotifier();
    await Promise.all([deliver(s.db, n, T0), deliver(s.db, n, T0), deliver(s.db, n, T0)]);
    expect(n.sent).toHaveLength(2);
    expect((await s.db.query(`SELECT count(*)::int AS n FROM notifications WHERE status='sent'`))[0].n).toBe(2);
  });
});

describe('reporty pro vedení', () => {
  it('po osobách: přiřazeno a vyřešeno za období, nevyřešené a po lhůtě teď; bez řešitele; vlastní období', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    s.form({ email: 'a@example.com' });                          // Adam – zůstane bez reakce
    s.form({ email: 'b@example.com' });                          // Adam – odpoví
    s.form({ email: 'c@example.com', subject: 'Obecný dotaz', body: 'Jméno: C\nE-mail: c@example.com' }); // bez řešitele
    await s.run();
    s.clock.advance(5); s.sent('adam', 'b@example.com'); await s.run();
    s.clock.advance(60); await s.run();                           // eskalace u čekajících
    const r = (await app.inject({ url: '/api/reports?days=7', headers: as('martin') })).json();
    const adam = r.byOwner.find((x: any) => x.id === 'adam');
    expect(adam).toMatchObject({ total: 2, resolved: 1, waiting: 1, waiting_now: 1, overdue_now: 1 });
    const eva = r.byOwner.find((x: any) => x.id === 'eva');
    expect(eva).toMatchObject({ total: 0, waiting_now: 0 }); // aktivní obchodník bez poptávek je v seznamu taky
    expect(r.byOwner.find((x: any) => x.name === 'Bez řešitele')).toMatchObject({ total: 1, waiting_now: 1 });
    expect(r.current).toMatchObject({ waiting_now: 2, overdue_now: 2 });
    expect(r.total).toMatchObject({ total: 3, resolved: 1 });
    const empty = (await app.inject({ url: '/api/reports?from=2026-05-01&to=2026-05-31', headers: as('martin') })).json();
    expect(empty.total.total).toBe(0);
    expect(empty.current.waiting_now).toBe(2); // „teď" nezávisí na období
    const day = (await app.inject({ url: '/api/reports?from=2026-06-09&to=2026-06-09', headers: as('martin') })).json();
    expect(day.total.total).toBe(3);
    expect((await app.inject({ url: '/api/reports?from=2026-06-10&to=2026-06-01', headers: as('martin') })).statusCode).toBe(400);
  });
});

describe('poskytovatelé pošty', () => {
  const tokenRoute = { 'oauth2/v2.0/token': () => json({ access_token: 'T', expires_in: 3600 }) };
  function mock(routes: Record<string, (url: string) => Response>) {
    const calls: string[] = [];
    const f = (async (u: any) => { const url = String(u); calls.push(url); for (const [k, fn] of Object.entries(routes)) if (url.includes(k)) return fn(url); return json({}, 500); }) as typeof fetch;
    return { f, calls };
  }
  const mb = (o: any = {}) => ({ id: 'm', tenant_id: 't1', address: 'a@firma.cz', purpose: 'intake' as const, user_id: null, cursor: null, ...o });

  it('Graph: vypršený delta token (410) → nový dotaz od poslední synchronizace s přesahem', async () => {
    const m = mock({ ...tokenRoute, 'old-delta': () => json({}, 410),
      'messages/delta?': () => json({ value: [{ id: 'x', from: { emailAddress: { address: 'w@x.cz' } }, body: { content: 'b' }, receivedDateTime: '2026-06-09T07:00:00Z' }], '@odata.deltaLink': 'https://graph.microsoft.com/new-delta' }) });
    const p = new GraphProvider(new GraphAuth({ tenantId: 't', clientId: 'c', clientSecret: 's' }, m.f), m.f);
    const r = await p.fetchChanges(mb({ cursor: 'https://graph.microsoft.com/old-delta', last_sync_ok_at: new Date('2026-06-09T10:00:00Z') }));
    expect(r.nextCursor).toBe('https://graph.microsoft.com/new-delta');
    expect(r.messages).toHaveLength(1);
    expect(m.calls.find((c) => c.includes('messages/delta?'))).toContain('receivedDateTime ge 2026-06-09T09:00:00.000Z');
  });

  it('Graph: Odeslané bez obsahu zpráv (soukromí), včetně skryté kopie', async () => {
    const m = mock({ ...tokenRoute, 'sentitems': () => json({ value: [{ id: 's', bccRecipients: [{ emailAddress: { address: 'Z@x.cz' } }], sentDateTime: '2026-06-09T07:00:00Z' }], '@odata.deltaLink': 'https://graph.microsoft.com/d' }) });
    const p = new GraphProvider(new GraphAuth({ tenantId: 't', clientId: 'c', clientSecret: 's' }, m.f), m.f);
    const r = await p.fetchChanges(mb({ purpose: 'agent' }));
    expect(r.messages[0]).toMatchObject({ to: ['z@x.cz'], body: '' });
    const url = m.calls.find((c) => c.includes('sentitems'))!;
    expect(url).not.toMatch(/\$select=[^&]*body/);
  });

  it('Graph: 503 s Retry-After → chyba s pauzou', async () => {
    const m = mock({ ...tokenRoute, 'delta': () => json({}, 503, { 'retry-after': '42' }) });
    const p = new GraphProvider(new GraphAuth({ tenantId: 't', clientId: 'c', clientSecret: 's' }, m.f), m.f);
    await expect(p.fetchChanges(mb({ cursor: 'https://graph.microsoft.com/delta' }))).rejects.toMatchObject({ retryAfterSec: 42 });
  });

  it('Gmail: Odeslané se stahují jen jako hlavičky (format=metadata)', async () => {
    const m = mock({ 'oauth2.googleapis.com/token': () => json({ access_token: 'T', expires_in: 3600 }), '/profile': () => json({ historyId: '9' }),
      '/history': () => json({ history: [{ messagesAdded: [{ message: { id: 'g1' } }] }], historyId: '10' }),
      '/messages/g1': () => json({ labelIds: ['SENT'], internalDate: '1780000000000', payload: { headers: [{ name: 'To', value: 'z@x.cz' }, { name: 'Bcc', value: 'y@x.cz' }] } }) });
    const p = new GmailProvider(new GoogleTokens({ clientId: 'c', clientSecret: 's', refreshTokens: { 'a@firma.cz': 'R' } }, m.f), m.f);
    const r = await p.fetchChanges(mb({ cursor: '5', purpose: 'agent' }));
    expect(r.messages[0]).toMatchObject({ to: ['z@x.cz', 'y@x.cz'], body: '' });
    expect(m.calls.find((c) => c.includes('/messages/g1'))).toContain('format=metadata');
  });
});

describe('přihlášení a CSRF', () => {
  it('Microsoft přihlášení jen s pevným tenantem (ochrana proti podvržení e-mailu z cizího tenantu)', () => {
    expect(providersFromEnv({ MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's' } as any)).toHaveLength(0);
    expect(providersFromEnv({ MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's', MS_TENANT_ID: '0000-1111' } as any)[0].tenant).toBe('0000-1111');
  });

  it('akce z cizího webu (Origin) se odmítnou, ze stejného projdou', async () => {
    const db = await Db.open();
    await loadConfig(db, conf());
    const auth: AuthConfig = { secret: 'k'.repeat(32), baseUrl: 'https://lw.example', providers: [] };
    const app = buildApp({ db, clock: new FixedClock(T0), auth });
    await app.inject({ method: 'POST', url: '/ingest/tajny-token-1234567890', payload: { submissionId: '1', email: 'z@x.cz', name: 'Z' } });
    const [{ id }] = await db.query(`SELECT id FROM leads`);
    const cookie = `lw_session=${encodeURIComponent(sign(auth.secret, { u: 'a1', exp: Math.floor(Date.now() / 1000) + 60 }))}`;
    const claim = (origin: string) => app.inject({ method: 'POST', url: `/api/leads/${id}/claim`, headers: { cookie, origin, 'content-type': 'application/json' }, payload: '{}' });
    expect((await claim('https://zly.example')).statusCode).toBe(403);
    expect((await claim('https://lw.example')).statusCode).toBe(200);
  });
});
