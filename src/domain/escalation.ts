import type { Db } from '../db.js';
import { audit, loadPolicy, managersOf, nextEscalationAt } from './leads.js';
import { enqueue } from './notifier.js';

async function recipients(q: Db | { query: Db['query'] }, lead: any, target: string): Promise<string[]> {
  if (target === 'owner' && lead.owner_id) return [lead.owner_id];
  if (target === 'manager') {
    if (lead.owner_id) {
      const [o] = await q.query(`SELECT manager_id FROM users WHERE id=$1`, [lead.owner_id]);
      if (o?.manager_id) return [o.manager_id];
    }
    const m = await q.query(`SELECT id FROM users WHERE tenant_id=$1 AND role='manager' ORDER BY id`, [lead.tenant_id]);
    if (m.length) return [m[0].id];
  }
  if (target === 'account_owner') {
    const o = await q.query(`SELECT id FROM users WHERE tenant_id=$1 AND role='owner' ORDER BY id`, [lead.tenant_id]);
    if (o.length) return o.map((x: any) => x.id);
  }
  return managersOf(q as any, lead.tenant_id); // bez řešitele upozorníme vedoucí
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

/** Schránka bez úspěšné synchronizace > 15 min → alarm vedoucím a majitelům (opakovaně nejdříve za 6 h). */
export async function checkHealth(db: Db, now: Date): Promise<number> {
  const stale = await db.query(
    `SELECT * FROM mailboxes WHERE coalesce(last_sync_ok_at, '-infinity') < $1 AND (last_alarm_at IS NULL OR last_alarm_at < $2)
       AND last_sync_ok_at IS NOT NULL`, [new Date(+now - STALE_MIN * 60_000), new Date(+now - REALARM_H * 3600_000)]);
  for (const mb of stale) {
    await db.tx(async (q) => {
      for (const uid of await managersOf(q, mb.tenant_id)) {
        await enqueue(q, now, { tenantId: mb.tenant_id, userId: uid, kind: 'health',
          subject: `Schránka ${mb.address} se nesynchronizuje`, body: mb.last_error ?? 'Poslední úspěšná synchronizace je starší než 15 minut.' });
      }
      await q.query(`UPDATE mailboxes SET last_alarm_at=$2 WHERE id=$1`, [mb.id, now]);
    });
  }
  return stale.length;
}

const SILENCE_REALARM_H = 24;

/** Detekce ticha: intake schránka, do které nic nedorazilo déle než `silence_hours`, může znamenat rozbitý formulář nebo spam filtr. */
export async function checkSilence(db: Db, now: Date): Promise<number> {
  const boxes = await db.query(
    `SELECT m.*, coalesce((SELECT max(received_at) FROM raw_messages r WHERE r.mailbox_id=m.id AND r.folder='inbox'), m.created_at) AS last_msg
       FROM mailboxes m WHERE m.purpose='intake' AND m.silence_hours IS NOT NULL
        AND (m.last_silence_alarm_at IS NULL OR m.last_silence_alarm_at < $1)`, [new Date(+now - SILENCE_REALARM_H * 3600_000)]);
  let n = 0;
  for (const mb of boxes) {
    if (+now - +mb.last_msg < mb.silence_hours * 3600_000) continue;
    n++;
    await db.tx(async (q) => {
      for (const uid of await managersOf(q, mb.tenant_id)) {
        await enqueue(q, now, { tenantId: mb.tenant_id, userId: uid, kind: 'silence',
          subject: `Do schránky ${mb.address} nepřišla žádná poptávka ${mb.silence_hours}+ h`,
          body: 'Zkontrolujte, že formulář na webu odesílá e-maily (SPF/DKIM, spam filtr) a že webhook funguje. Pokud je to běžné (víkend, svátky), upravte limit v konfiguraci.' });
      }
      await q.query(`UPDATE mailboxes SET last_silence_alarm_at=$2 WHERE id=$1`, [mb.id, now]);
    });
  }
  return n;
}

/** Retence: smaže surové zprávy starší než tenants.retention_days a odeslaná upozornění starší než 90 dní. Běží nejvýš jednou denně. */
export async function runRetention(db: Db, now: Date): Promise<boolean> {
  const [st] = await db.query(`SELECT last_retention_at FROM worker_state WHERE id='main'`);
  if (st?.last_retention_at && +now - +st.last_retention_at < 23 * 3600_000) return false;
  await db.query(`DELETE FROM raw_messages r USING tenants t WHERE r.tenant_id=t.id AND t.retention_days IS NOT NULL AND r.received_at < $1::timestamptz - (t.retention_days || ' days')::interval`, [now]);
  await db.query(`DELETE FROM notifications WHERE status='sent' AND created_at < $1`, [new Date(+now - 90 * 86400_000)]);
  await db.query(`DELETE FROM webhook_deliveries WHERE status='sent' AND created_at < $1`, [new Date(+now - 30 * 86400_000)]);
  await db.query(`INSERT INTO worker_state (id, last_retention_at) VALUES ('main',$1) ON CONFLICT (id) DO UPDATE SET last_retention_at=$1`, [now]);
  return true;
}
