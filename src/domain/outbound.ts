/** Odchozí webhooky pro CRM klienta (FR-16): událost → fronta v DB → doručení s podpisem HMAC a opakováním. */
import type { Db, Q } from '../db.js';
import { hmacHex } from '../crypto.js';

const rid = () => globalThis.crypto.randomUUID();
export const WEBHOOK_MAX_ATTEMPTS = 8;

export async function enqueueWebhooks(q: Q, now: Date, tenantId: string, leadId: string, type: string, actor: string, data: object) {
  const eps = await q.query(`SELECT * FROM webhook_endpoints WHERE tenant_id=$1`, [tenantId]);
  const event = `lead.${type}`;
  const hit = eps.filter((e) => e.events.length === 0 || e.events.includes(event));
  if (!hit.length) return;
  const [l] = await q.query(
    `SELECT id, status, contact_name, contact_email, contact_phone, subject, department, owner_id, source, received_at, first_response_at FROM leads WHERE id=$1`, [leadId]);
  if (!l) return;
  const payload = {
    event, at: now.toISOString(), actor, data,
    lead: { id: l.id, status: l.status, name: l.contact_name, email: l.contact_email, phone: l.contact_phone, subject: l.subject,
      department: l.department, ownerId: l.owner_id, source: l.source, receivedAt: l.received_at, firstResponseAt: l.first_response_at },
  };
  for (const e of hit)
    await q.query(`INSERT INTO webhook_deliveries (id, tenant_id, endpoint_id, event, lead_id, payload, next_attempt_at, created_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$7)`,
      [rid(), tenantId, e.id, event, leadId, JSON.stringify(payload), now]);
}

export async function deliverWebhooks(db: Db, now: Date, f: typeof fetch = fetch) {
  // zabrání dvojímu doručení při více workerech (stejný princip jako outbox upozornění)
  const claimed = await db.query(
    `UPDATE webhook_deliveries SET next_attempt_at=$2 WHERE id IN (
        SELECT id FROM webhook_deliveries WHERE status='pending' AND next_attempt_at<=$1 ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING id`, [now, new Date(+now + 5 * 60_000)]);
  if (!claimed.length) return;
  const due = await db.query(
    `SELECT d.*, e.url, e.secret FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id
      WHERE d.id = ANY($1) ORDER BY d.created_at`, [claimed.map((c) => c.id)]);
  for (const d of due) {
    const body = JSON.stringify(d.payload);
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json', 'x-leadwatch-event': d.event, 'x-leadwatch-delivery': d.id };
      if (d.secret) headers['x-leadwatch-signature'] = 'sha256=' + (await hmacHex(d.secret, body));
      const r = await f(d.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000), redirect: 'error' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await db.query(`UPDATE webhook_deliveries SET status='sent', attempts=attempts+1, last_error=NULL WHERE id=$1`, [d.id]);
    } catch (e: any) {
      const attempts = d.attempts + 1;
      await db.query(`UPDATE webhook_deliveries SET attempts=$2, status=$3, last_error=$4, next_attempt_at=$5 WHERE id=$1`,
        [d.id, attempts, attempts >= WEBHOOK_MAX_ATTEMPTS ? 'failed' : 'pending', String(e.message).slice(0, 300), new Date(+now + 30_000 * 2 ** (attempts - 1))]);
    }
  }
}
