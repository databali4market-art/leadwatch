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

/** Outbox: odeslání s opakováním a rostoucí pauzou (30 s, 60 s, 120 s, …). */
export async function deliver(db: Db, notifier: Notifier, now: Date, baseUrl?: string) {
  const due = await db.query(
    `SELECT n.*, u.email, u.name AS uname FROM notifications n JOIN users u ON u.id=n.user_id
      WHERE n.status='pending' AND n.next_attempt_at<=$1 ORDER BY n.created_at LIMIT 50`, [now]);
  for (const n of due) {
    try {
      const link = baseUrl && n.lead_id ? `\n\nOtevřít v LeadWatch: ${baseUrl}/#lead=${n.lead_id}` : '';
      await notifier.send({ email: n.email, name: n.uname }, n.subject, n.body + link);
      await db.query(`UPDATE notifications SET status='sent', attempts=attempts+1 WHERE id=$1`, [n.id]);
    } catch (e: any) {
      const attempts = n.attempts + 1;
      await db.query(`UPDATE notifications SET attempts=$2, status=$3, last_error=$4, next_attempt_at=$5 WHERE id=$1`,
        [n.id, attempts, attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', String(e.message),
          new Date(+now + 30_000 * 2 ** (attempts - 1))]);
    }
  }
}

