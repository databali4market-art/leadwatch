import type { Db } from '../db.js';
import { audit, loadPolicy, managersOf, nextEscalationAt } from './leads.js';
import { enqueue } from './notifier.js';

async function recipients(q: { query: Db['query'] }, lead: any, target: string): Promise<string[]> {
  const active = async (id: string | null) => id ? (await q.query(`SELECT id, manager_id FROM users WHERE id=$1 AND active`, [id]))[0] : undefined;
  const owner = await active(lead.owner_id);
  if (target === 'owner' && owner) return [owner.id];
  if (target === 'manager' || target === 'owner') { // řešitel chybí nebo byl deaktivován → jeho vedoucí
    const mgr = await active(owner?.manager_id ?? null);
    if (mgr) return [mgr.id];
    const m = await q.query(`SELECT id FROM users WHERE tenant_id=$1 AND active AND role='manager' ORDER BY id`, [lead.tenant_id]);
    if (m.length) return [m[0].id];
  }
  const o = await q.query(`SELECT id FROM users WHERE tenant_id=$1 AND active AND role='owner' ORDER BY id`, [lead.tenant_id]);
  if (o.length) return o.map((x: any) => x.id);
  return managersOf(q as any, lead.tenant_id);
}

/**
 * Provede splatné eskalační kroky. FOR UPDATE SKIP LOCKED + PK (lead, step)
 * zaručují, že se krok provede nejvýše jednou i s více workery.
 */
export async function runEscalations(db: Db, now: Date): Promise<number> {
  return db.tx(async (q) => {
    const due = await q.query(
      `SELECT * FROM leads WHERE status IN ('new','unassigned') AND next_escalation_at <= $1
        ORDER BY next_escalation_at LIMIT 50 FOR UPDATE SKIP LOCKED`, [now]);
    let done = 0;
    for (const lead of due) {
      const [tenant] = await q.query(`SELECT tz FROM tenants WHERE id=$1`, [lead.tenant_id]);
      const { hours, steps } = await loadPolicy(q, lead.policy_id, tenant.tz);
      const step = lead.escalation_step;
      const first = await q.query(`INSERT INTO escalations (lead_id, step, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING step`, [lead.id, step, now]);
      if (first.length && steps[step]) {
        const label = lead.contact_name ?? lead.contact_email ?? 'neznámý zákazník';
        const to = await recipients(q, lead, steps[step].target);
        for (const uid of to) {
          await enqueue(q, now, { tenantId: lead.tenant_id, userId: uid, leadId: lead.id, kind: 'escalation',
            subject: `Poptávka bez reakce (${steps[step].afterMin} min): ${label}`, body: `${lead.subject ?? ''}\n${lead.message ?? ''}` });
        }
        await audit(q, lead.tenant_id, lead.id, now, 'system', 'escalated', { step, target: steps[step].target, notified: to });
        done++;
      }
      await q.query(`UPDATE leads SET escalation_step=$2, next_escalation_at=$3, updated_at=$4 WHERE id=$1`,
        [lead.id, step + 1, nextEscalationAt(lead.sla_started_at, steps, step + 1, hours), now]);
    }
    return done;
  });
}

const STALE_MIN = 15;
const REALARM_H = 6;

/**
 * Schránka bez úspěšné synchronizace > 15 min (i taková, která se od připojení nesynchronizovala ani jednou)
 * → alarm vedoucím a majitelům (opakovaně nejdříve za 6 h). Řádek se „zabere" UPDATE … RETURNING
 * ve stejné transakci jako zápis upozornění, takže při více workerech alarm odejde jen jednou.
 */
export async function checkHealth(db: Db, now: Date): Promise<number> {
  const stale = await db.query(
    `SELECT id FROM mailboxes WHERE active AND coalesce(last_sync_ok_at, created_at) < $1 AND (last_alarm_at IS NULL OR last_alarm_at < $2)`,
    [new Date(+now - STALE_MIN * 60_000), new Date(+now - REALARM_H * 3600_000)]);
  let n = 0;
  for (const { id } of stale) {
    await db.tx(async (q) => {
      const [mb] = await q.query(
        `UPDATE mailboxes SET last_alarm_at=$2 WHERE id=$1 AND (last_alarm_at IS NULL OR last_alarm_at < $3) RETURNING *`,
        [id, now, new Date(+now - REALARM_H * 3600_000)]);
      if (!mb) return;
      n++;
      const why = mb.last_sync_ok_at ? 'Poslední úspěšná synchronizace je starší než 15 minut.' : 'Schránka se od připojení ani jednou nesynchronizovala (přístupy, oprávnění, adresa).';
      for (const uid of await managersOf(q, mb.tenant_id)) {
        await enqueue(q, now, { tenantId: mb.tenant_id, userId: uid, kind: 'health',
          subject: `Schránka ${mb.address} se nesynchronizuje`, body: `${why}${mb.last_error ? `\nPoslední chyba: ${mb.last_error}` : ''}\nDokud to trvá, nové poptávky z této schránky se nehlídají.` });
      }
    });
  }
  return n;
}

const SILENCE_REALARM_H = 24;

/** Detekce ticha: intake schránka, do které nic nedorazilo déle než `silence_hours`, může znamenat rozbitý formulář nebo spam filtr. */
export async function checkSilence(db: Db, now: Date): Promise<number> {
  const boxes = await db.query(
    `SELECT m.*, coalesce((SELECT max(received_at) FROM raw_messages r WHERE r.mailbox_id=m.id AND r.folder='inbox'), m.created_at) AS last_msg
       FROM mailboxes m WHERE m.active AND m.purpose='intake' AND m.silence_hours IS NOT NULL
        AND (m.last_silence_alarm_at IS NULL OR m.last_silence_alarm_at < $1)`, [new Date(+now - SILENCE_REALARM_H * 3600_000)]);
  let n = 0;
  for (const mb of boxes) {
    if (+now - +mb.last_msg < mb.silence_hours * 3600_000) continue;
    await db.tx(async (q) => {
      const got = await q.query(`UPDATE mailboxes SET last_silence_alarm_at=$2 WHERE id=$1 AND (last_silence_alarm_at IS NULL OR last_silence_alarm_at < $3) RETURNING id`,
        [mb.id, now, new Date(+now - SILENCE_REALARM_H * 3600_000)]);
      if (!got.length) return;
      n++;
      for (const uid of await managersOf(q, mb.tenant_id)) {
        await enqueue(q, now, { tenantId: mb.tenant_id, userId: uid, kind: 'silence',
          subject: `Do schránky ${mb.address} nepřišla žádná poptávka ${mb.silence_hours}+ h`,
          body: 'Zkontrolujte, že formulář na webu odesílá e-maily (SPF/DKIM, spam filtr) a že webhook funguje. Pokud je to běžné (víkend, svátky), upravte limit v konfiguraci.' });
      }
    });
  }
  return n;
}

/** Retence: smaže surové zprávy starší než tenants.retention_days a odeslaná upozornění starší než 90 dní. Běží nejvýš jednou denně. */
export async function runRetention(db: Db, now: Date): Promise<boolean> {
  // zabrání souběhu více workerů: úklid si „zabere" jen ten, komu projde podmíněný zápis
  const claimed = await db.query(
    `INSERT INTO worker_state (id, last_retention_at) VALUES ('main',$1)
       ON CONFLICT (id) DO UPDATE SET last_retention_at=$1 WHERE worker_state.last_retention_at IS NULL OR worker_state.last_retention_at < $2
       RETURNING id`, [now, new Date(+now - 23 * 3600_000)]);
  if (!claimed.length) return false;
  await db.query(`DELETE FROM raw_messages r USING tenants t WHERE r.tenant_id=t.id AND t.retention_days IS NOT NULL AND r.received_at < $1::timestamptz - (t.retention_days || ' days')::interval`, [now]);
  await db.query(`DELETE FROM notifications WHERE status='sent' AND created_at < $1`, [new Date(+now - 90 * 86400_000)]);
  await db.query(`DELETE FROM webhook_deliveries WHERE status='sent' AND created_at < $1`, [new Date(+now - 30 * 86400_000)]);
  await db.query(`DELETE FROM notifications WHERE status IN ('failed','skipped') AND created_at < $1`, [new Date(+now - 180 * 86400_000)]);
  return true;
}
