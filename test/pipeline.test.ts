import { describe, it, expect } from 'vitest';
import { setup } from './helpers.js';

describe('pipeline', () => {
  it('formulář → lead přiřazený podle pravidla, audit, notifikace', async () => {
    const s = await setup();
    s.form();
    await s.run();
    const [l] = await s.leads();
    expect(l).toMatchObject({ status: 'new', owner_id: 'adam', department: 'Nové vozy', contact_email: 'jan@example.com', parse_status: 'ok' });
    expect(s.notifier.sent.map((x) => x.to)).toEqual(['adam@novak-auto.example']);
    const ev = await s.db.query(`SELECT type FROM lead_events WHERE lead_id=$1 ORDER BY at, id`, [l.id]);
    expect(ev.map((e) => e.type)).toContain('created');
  });

  it('idempotence: opakované stažení téže stránky nevytvoří druhý lead', async () => {
    const s = await setup();
    s.form();
    await s.run();
    await s.db.query(`UPDATE mailboxes SET cursor=NULL`); // simulace pádu před uložením kurzoru
    await s.run();
    expect(await s.leads()).toHaveLength(1);
  });

  it('výpadek poskytovatele: nic se neztratí, kurzor se neposune', async () => {
    const s = await setup();
    s.provider.failing = true;
    s.form();
    await s.run();
    expect(await s.leads()).toHaveLength(0);
    s.provider.failing = false;
    s.clock.advance(1); // po chybě se další pokus odkládá (30 s)
    await s.run();
    expect(await s.leads()).toHaveLength(1);
  });

  it('bez shody pravidla zůstane nepřiřazený a upozorní se vedoucí', async () => {
    const s = await setup();
    s.form({ subject: 'Dotaz', body: 'Jméno: Petr\nE-mail: petr@example.com\nZpráva: cokoliv jiného' });
    await s.run();
    const [l] = await s.leads();
    expect(l.status).toBe('unassigned');
    expect(s.notifier.sent.some((x) => x.to.startsWith('martin'))).toBe(true);
  });

  it('nerozpoznaný formulář se nezahodí', async () => {
    const s = await setup();
    s.form({ subject: 'nové vozy', body: 'ozvěte se mi prosím' });
    await s.run();
    const [l] = await s.leads();
    expect(l.parse_status).toBe('failed');
  });

  it('eskalace 30 / 120 / 480 min: řešitel, vedoucí, majitelka; každý krok jednou', async () => {
    const s = await setup();
    s.form();
    await s.run();
    s.notifier.sent.length = 0;
    s.clock.advance(31); await s.run();
    expect(s.notifier.sent.map((x) => x.to)).toEqual(['adam@novak-auto.example']);
    s.clock.advance(90); await s.run();   // 121 min
    s.clock.advance(360); await s.run();  // 481 min (pracovní doba končí v 17:00 → 9:00+480 = 17:00)
    await s.run(); await s.run();
    expect(s.notifier.sent.map((x) => x.to.split('@')[0])).toEqual(['adam', 'martin', 'olga']);
    const esc = await s.db.query(`SELECT step FROM escalations ORDER BY step`);
    expect(esc.map((e) => e.step)).toEqual([0, 1, 2]);
  });

  it('po výpadku workeru se zmeškané kroky dohrají', async () => {
    const s = await setup();
    s.form(); await s.run(); s.notifier.sent.length = 0;
    s.clock.advance(60 * 24 * 3); // worker 3 dny nejel
    await s.run(); await s.run(); await s.run();
    expect(s.notifier.sent.map((x) => x.to.split('@')[0])).toEqual(['adam', 'martin', 'olga']);
  });

  it('odeslaný e-mail zákazníkovi zastaví lhůtu bez zásahu; obsah se neukládá', async () => {
    const s = await setup();
    s.form(); await s.run();
    s.clock.advance(12);
    s.sent('adam', 'jan@example.com');
    await s.run();
    const [l] = await s.leads();
    expect(l.status).toBe('answered');
    expect(l.next_escalation_at).toBeNull();
    expect(l.responded_by).toBe('adam');
    const [raw] = await s.db.query(`SELECT body FROM raw_messages WHERE folder='sent'`);
    expect(raw.body).toBeNull();
    s.notifier.sent.length = 0;
    s.clock.advance(600); await s.run();
    expect(s.notifier.sent).toHaveLength(0);
  });

  it('přeposlání kolegovi se nepočítá jako odpověď', async () => {
    const s = await setup();
    s.form(); await s.run();
    s.sent('adam', 'eva@novak-auto.example');
    await s.run();
    expect((await s.leads())[0].status).toBe('new');
  });

  it('zákazník píše znovu po odpovědi → lhůta běží znovu', async () => {
    const s = await setup();
    s.form(); await s.run();
    s.clock.advance(5); s.sent('adam', 'jan@example.com'); await s.run();
    s.clock.advance(60);
    s.provider.push('poptavky@novak-auto.example', { id: 'again', folder: 'inbox', from: 'jan@example.com', to: ['poptavky@novak-auto.example'], subject: 'Re: nové vozy', body: 'a ještě dotaz', receivedAt: s.clock.now() });
    await s.run();
    const [l] = await s.leads();
    expect(l.status).toBe('new');
    expect(l.next_escalation_at).not.toBeNull();
  });

  it('e-mail a webhook téhož zákazníka se sloučí do jednoho leadu', async () => {
    const s = await setup();
    s.form(); await s.run();
    const { buildApp } = await import('../src/server.js');
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    const r = await app.inject({ method: 'POST', url: '/ingest/demo-token', payload: { submissionId: 'a1', email: 'jan@example.com', name: 'Jan Novák' } });
    expect(r.json()).toEqual({ ok: true, result: 'merged' });
    expect(await s.leads()).toHaveLength(1);
  });

  it('notifikace se při výpadku brány opakují', async () => {
    const s = await setup();
    s.notifier.failNext = 2;
    s.form(); await s.run();
    expect(s.notifier.sent).toHaveLength(0);
    for (let i = 0; i < 3; i++) { s.clock.advance(2); await s.run(); }
    expect(s.notifier.sent).toHaveLength(1);
  });

  it('alarm nesynchronizující se schránky, opakovaně nejdříve za 6 h', async () => {
    const s = await setup();
    await s.run();
    s.provider.failing = true;
    s.clock.advance(16); await s.run();
    const alarms = () => s.notifier.sent.filter((x) => x.subject.includes('nesynchronizuje'));
    expect(alarms().length).toBeGreaterThan(0);
    const n = alarms().length;
    s.clock.advance(60); await s.run();
    expect(alarms()).toHaveLength(n);
    s.clock.advance(6 * 60); await s.run();
    expect(alarms().length).toBeGreaterThan(n);
  });
});
