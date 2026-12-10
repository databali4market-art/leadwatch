import { describe, it, expect } from 'vitest';
import { setup, T0 } from './helpers.js';
import { buildApp } from '../src/server.js';
import { syncMailbox } from '../src/domain/ingest.js';
import { deliverWebhooks } from '../src/domain/outbound.js';
import { hmacHex } from '../src/crypto.js';

const as = (u: string) => ({ 'x-user-id': u });

describe('odolnost workeru', () => {
  it('po chybě se sync odkládá a hlásí chybu; po uplynutí lhůty běží znovu', async () => {
    const s = await setup();
    s.provider.failing = true;
    await s.run();
    const [mb] = await s.db.query(`SELECT * FROM mailboxes WHERE id='mb-intake'`);
    expect(mb.fail_count).toBe(1);
    expect(mb.last_error).toContain('simulovaný výpadek');
    expect(+mb.next_sync_at - +T0).toBe(30_000);
    await s.run(); // stejný čas → přeskočeno, fail_count se nezvýší
    expect((await s.db.query(`SELECT fail_count FROM mailboxes WHERE id='mb-intake'`))[0].fail_count).toBe(1);
    s.clock.advance(1);
    await s.run();
    expect((await s.db.query(`SELECT fail_count FROM mailboxes WHERE id='mb-intake'`))[0].fail_count).toBe(2);
  });

  it('Retry-After od poskytovatele se respektuje', async () => {
    const s = await setup();
    const [mb] = await s.db.query(`SELECT * FROM mailboxes WHERE id='mb-intake'`);
    const p = { fetchChanges: async () => { throw new Error('Graph 429, zkusit za 120 s'); } };
    await syncMailbox(s.db, p, T0, mb);
    expect(+(await s.db.query(`SELECT next_sync_at FROM mailboxes WHERE id='mb-intake'`))[0].next_sync_at - +T0).toBe(120_000);
  });

  it('jednu schránku čte jen jeden worker (nájem)', async () => {
    const s = await setup();
    const [mb] = await s.db.query(`SELECT * FROM mailboxes WHERE id='mb-intake'`);
    let calls = 0;
    const slow = { fetchChanges: async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return { messages: [], nextCursor: '1' }; } };
    const r = await Promise.all([syncMailbox(s.db, slow, T0, mb), syncMailbox(s.db, slow, T0, mb)]);
    expect(calls).toBe(1);
    expect(r.sort()).toEqual(['ok', 'skipped']);
  });

  it('/healthz: 503 před prvním průchodem, 200 po něm, 503 po 3 minutách ticha', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(503);
    await s.run();
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    s.clock.advance(4);
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(503);
  });

  it('detekce ticha: alarm vedoucím, opakovaně nejdříve za 24 h', async () => {
    const s = await setup();
    await s.db.query(`UPDATE mailboxes SET silence_hours=24, created_at=$1 WHERE id='mb-intake'`, [T0]); // created_at z DB hodin → sjednotit s testovacími
    await s.run();
    const alarms = () => s.notifier.sent.filter((x) => x.subject.includes('nepřišla žádná poptávka'));
    s.clock.advance(60 * 25); await s.run();
    expect(alarms().length).toBe(2); // olga + martin
    s.clock.advance(60 * 5); await s.run();
    expect(alarms().length).toBe(2);
    s.clock.advance(60 * 20); await s.run();
    expect(alarms().length).toBe(4);
  });

  it('retence smaže staré surové zprávy, čerstvé nechá', async () => {
    const s = await setup();
    await s.db.query(`UPDATE tenants SET retention_days=30`);
    s.form(); await s.run();
    s.clock.advance(60 * 24 * 31); s.form(); await s.run();
    const raw = await s.db.query(`SELECT message_id FROM raw_messages`);
    expect(raw.map((r) => r.message_id)).toEqual(['m2']);
    expect(await s.leads()).toHaveLength(2); // leady zůstávají, maže se jen surový obsah
  });

  it('upozornění nesou odkaz na lead', async () => {
    const s = await setup();
    s.form();
    const { tick } = await import('../src/worker.js');
    await tick(s.db, { provider: s.provider, notifier: s.notifier, now: s.clock.now(), baseUrl: 'https://lw.example' });
    expect(s.notifier.sent[0].body).toMatch(/https:\/\/lw\.example\/#lead=[0-9a-f-]{36}/);
  });
});

describe('zpevnění webhooku a hlaviček', () => {
  it('podepsaný zdroj: bez/se špatným podpisem 401, se správným projde', async () => {
    const s = await setup();
    await s.db.query(`UPDATE intake_sources SET hmac_secret='0123456789abcdef-secret'`);
    const app = buildApp({ db: s.db, clock: s.clock });
    const body = JSON.stringify({ submissionId: 'h1', name: 'Jan', email: 'jan@example.com' });
    const post = (sig?: string) => app.inject({ method: 'POST', url: '/ingest/demo-token', payload: body, headers: { 'content-type': 'application/json', ...(sig ? { 'x-leadwatch-signature': sig } : {}) } });
    expect((await post()).statusCode).toBe(401);
    expect((await post('sha256=deadbeef')).statusCode).toBe(401);
    expect((await post('sha256=' + (await hmacHex('0123456789abcdef-secret', body)))).statusCode).toBe(200);
  });

  it('limit počtu požadavků na webhook → 429', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, limits: { webhookPerMin: 2 } });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: 'POST', url: '/ingest/demo-token', payload: { submissionId: 'r' + i, email: 'a@x.cz' } })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('příliš dlouhá zpráva je odmítnuta, čas z budoucnosti se opraví na příjem', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock });
    expect((await app.inject({ method: 'POST', url: '/ingest/demo-token', payload: { submissionId: 'x', message: 'a'.repeat(10_001) } })).statusCode).toBe(400);
    await app.inject({ method: 'POST', url: '/ingest/demo-token', payload: { submissionId: 'f', email: 'a@x.cz', submittedAt: '2099-01-01T00:00:00Z' } });
    expect(+(await s.leads())[0].received_at).toBe(+T0);
  });

  it('bezpečnostní hlavičky a no-store na API', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    const r = await app.inject({ url: '/api/me', headers: as('olga') });
    expect(r.headers['content-security-policy']).toContain("script-src 'self'");
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe('funkce pro klienty', () => {
  async function withLead() {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    s.form(); await s.run();
    const id = (await s.leads())[0].id as string;
    return { s, app, id };
  }

  it('poznámka se zapíše do auditu a nezastaví lhůtu', async () => {
    const { s, app, id } = await withLead();
    const r = await app.inject({ method: 'POST', url: `/api/leads/${id}/note`, headers: as('adam'), payload: { text: 'Volal jsem, nebere' } });
    expect(r.statusCode).toBe(200);
    expect((await s.leads())[0].status).toBe('new');
    expect((await app.inject({ url: `/api/leads/${id}/events`, headers: as('adam') })).json().some((e: any) => e.type === 'note' && e.data.text.includes('nebere'))).toBe(true);
    expect((await app.inject({ method: 'POST', url: `/api/leads/${id}/note`, headers: as('eva'), payload: { text: 'x' } })).statusCode).toBe(403);
  });

  it('GDPR export a výmaz: jen majitel, smaže vše včetně surové zprávy, zanechá záznam bez osobních údajů', async () => {
    const { s, app, id } = await withLead();
    expect((await app.inject({ url: `/api/leads/${id}/export`, headers: as('martin') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/leads/${id}`, headers: as('adam') })).statusCode).toBe(403);
    const ex = (await app.inject({ url: `/api/leads/${id}/export`, headers: as('olga') })).json();
    expect(ex.lead.contact_email).toBe('jan@example.com');
    expect(ex.rawMessages).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: `/api/leads/${id}`, headers: as('olga') })).statusCode).toBe(200);
    for (const t of ['leads', 'lead_events', 'notifications', 'raw_messages', 'escalations'])
      expect((await s.db.query(`SELECT count(*)::int AS n FROM ${t}`))[0].n, t).toBe(0);
    const audit = await s.db.query(`SELECT type, data FROM tenant_audit ORDER BY at, id`);
    expect(audit.map((a) => a.type).sort()).toEqual(['lead_erased', 'lead_exported']);
    expect(JSON.stringify(audit)).not.toContain('jan@example.com');
  });

  it('reporty: souhrn, podle osob; agent nemá přístup', async () => {
    const { s, app, id } = await withLead();
    s.clock.advance(31); await s.run();          // eskalace → porušená lhůta
    s.form({ email: 'dva@example.com', name: 'Dva' }); await s.run();
    s.clock.advance(5); s.sent('adam', 'dva@example.com'); await s.run();
    const r = (await app.inject({ url: '/api/reports?days=30', headers: as('martin') })).json();
    expect(r.total).toMatchObject({ total: 2, responded: 1, breached: 1 });
    expect(r.byOwner[0]).toMatchObject({ name: 'Adam Obchodník', total: 2 });
    expect(r.daily).toEqual([{ day: '2026-06-09', n: 2, responded: 1 }]);
    expect((await app.inject({ url: '/api/reports', headers: as('adam') })).statusCode).toBe(403);
    const st = (await app.inject({ url: '/api/stats', headers: as('olga') })).json();
    expect(st.slaCompliance).toBe(50);
    void id;
  });

  it('nastavení: vedoucí vidí pravidla, schránky i zdroje bez tajných hodnot', async () => {
    const { app } = await withLead();
    const r = (await app.inject({ url: '/api/settings', headers: as('martin') })).json();
    expect(r.rules.map((x: any) => x.name)).toEqual(['Nové vozy', 'Servis']);
    expect(r.mailboxes).toHaveLength(3);
    expect(JSON.stringify(r)).not.toMatch(/token_hash|hmac_secret|secret/);
    expect((await app.inject({ url: '/api/settings', headers: as('adam') })).statusCode).toBe(403);
  });
});

describe('odchozí webhooky (CRM)', () => {
  it('událost se zařadí, doručí podepsaná a při selhání zopakuje', async () => {
    const s = await setup();
    await s.db.query(`INSERT INTO webhook_endpoints (id, tenant_id, url, secret, events) VALUES ('w1','t1','https://crm.example/hook','0123456789abcdef-secret','{lead.created,lead.escalated}')`);
    s.form(); await s.run();
    const pending = await s.db.query(`SELECT event FROM webhook_deliveries`);
    expect(pending.map((p) => p.event)).toEqual(['lead.created']); // 'assigned' není v odběru

    const seen: any[] = [];
    let fail = true;
    const f = (async (url: string, init: any) => { seen.push({ url, init }); return new Response('', { status: fail ? 500 : 200 }); }) as unknown as typeof fetch;
    await deliverWebhooks(s.db, s.clock.now(), f);
    expect((await s.db.query(`SELECT status, attempts FROM webhook_deliveries`))[0]).toEqual({ status: 'pending', attempts: 1 });
    fail = false; s.clock.advance(1);
    await deliverWebhooks(s.db, s.clock.now(), f);
    expect((await s.db.query(`SELECT status FROM webhook_deliveries`))[0].status).toBe('sent');
    const last = seen.at(-1);
    expect(last.url).toBe('https://crm.example/hook');
    expect(last.init.headers['x-leadwatch-event']).toBe('lead.created');
    expect(last.init.headers['x-leadwatch-signature']).toBe('sha256=' + (await hmacHex('0123456789abcdef-secret', last.init.body)));
    expect(JSON.parse(last.init.body).lead).toMatchObject({ email: 'jan@example.com', ownerId: 'adam' });
  });
});
