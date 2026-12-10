import type { Db, Q } from '../db.js';
import { id } from './leads.js';

export interface Notifier {
  send(to: { email: string; name: string }, subject: string, body: string): Promise<void>;
}

export class MemoryNotifier implements Notifier {
  sent: { to: string; subject: string; body: string }[] = [];
  failNext = 0;
  async send(to: { email: string }, subject: string, body: string) {
    if (this.failNext > 0) { this.failNext--; throw new Error('brána nedostupná'); }
    this.sent.push({ to: to.email, subject, body });
  }
}

export async function enqueue(q: Q, now: Date, n: { tenantId: string; userId: string; leadId?: string; kind: string; subject: string; body: string }) {
  await q.query(
    `INSERT INTO notifications (id, tenant_id, user_id, lead_id, kind, subject, body, next_attempt_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
    [id(), n.tenantId, n.userId, n.leadId ?? null, n.kind, n.subject, n.body, now]);
}

export const MAX_ATTEMPTS = 8;

const CLAIM_MS = 5 * 60_000;

/**
 * Outbox: odeslání s opakováním a rostoucí pauzou (30 s, 60 s, 120 s, …, max 8 pokusů).
 * Dávka se nejdřív „zabere" (posun next_attempt_at o 5 min přes FOR UPDATE SKIP LOCKED), takže dva workery
 * stejné upozornění neodešlou dvakrát; když worker během odesílání spadne, po 5 minutách ho zkusí jiný.
 */
export async function deliver(db: Db, notifier: Notifier, now: Date, baseUrl?: string) {
  const due = await db.query(
    `UPDATE notifications SET next_attempt_at=$2 WHERE id IN (
        SELECT id FROM notifications WHERE status='pending' AND next_attempt_at<=$1 ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now, new Date(+now + CLAIM_MS)]);
  due.sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at));
  for (const n of due) {
    const [u] = await db.query(`SELECT email, name, active FROM users WHERE id=$1`, [n.user_id]);
    if (!u?.active) { await db.query(`UPDATE notifications SET status='skipped' WHERE id=$1`, [n.id]); continue; }
    try {
      const link = baseUrl && n.lead_id ? `\n\nOtevřít v LeadWatch: ${baseUrl}/#lead=${n.lead_id}` : '';
      await notifier.send({ email: u.email, name: u.name }, n.subject, n.body + link);
      await db.query(`UPDATE notifications SET status='sent', attempts=attempts+1, last_error=NULL WHERE id=$1`, [n.id]);
    } catch (e: any) {
      const attempts = n.attempts + 1;
      await db.query(`UPDATE notifications SET attempts=$2, status=$3, last_error=$4, next_attempt_at=$5 WHERE id=$1`,
        [n.id, attempts, attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', String(e?.message ?? e).slice(0, 500),
          new Date(+now + 30_000 * 2 ** (attempts - 1))]);
      if (attempts >= MAX_ATTEMPTS) console.error(`[upozornění] ${u.email}: vzdáno po ${attempts} pokusech: ${e?.message}`);
    }
  }
}
