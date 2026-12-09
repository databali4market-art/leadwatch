import type { Db, Q } from '../db.js';
import type { MailMessage, MailboxRef } from '../providers/types.js';
import { parseForm } from './parsing.js';
import { createLead, markResponded, reopen } from './leads.js';

/**
 * Zpracování jedné zprávy v jedné transakci (volající ji obalí):
 * uložení originálu (unikátní klíč schránka+ID), vznik leadu, detekce odpovědi.
 * Opakované zpracování téže zprávy nic nezmění → „alespoň jednou" + idempotence.
 */
export async function ingestMessage(q: Q, now: Date, mb: MailboxRef, m: MailMessage): Promise<string> {
  const isSent = m.folder === 'sent';
  const ins = await q.query(
    `INSERT INTO raw_messages (mailbox_id, message_id, tenant_id, folder, from_addr, subject, body, received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING message_id`,
    // soukromí: u odeslaných zpráv se obsah neukládá
    [mb.id, m.id, mb.tenant_id, m.folder, m.from, m.subject, isSent ? null : m.body, m.receivedAt]);
  if (ins.length === 0) return 'duplicate';

  if (isSent) return detectReply(q, now, mb, m);

  // zákazník píše znovu k již zodpovězené poptávce
  const sender = m.from.toLowerCase();
  const [answered] = await q.query(
    `SELECT * FROM leads WHERE tenant_id=$1 AND lower(contact_email)=$2 AND status='answered' AND first_response_at < $3
       ORDER BY received_at DESC LIMIT 1`, [mb.tenant_id, sender, m.receivedAt]);
  if (answered) { await reopen(q, now, answered, m.receivedAt); return 'reopened'; }

  const c = parseForm(m.body, m.replyTo);
  return createLead(q, now, {
    tenantId: mb.tenant_id, source: 'email', dedupeKey: `msg:${mb.id}:${m.id}`, receivedAt: m.receivedAt,
    name: c.name, email: c.email, phone: c.phone, subject: m.subject, message: c.message, fields: c.fields, parseStatus: c.status,
  });
}

/** Odchozí e-mail, jehož příjemcem je zákazník otevřeného leadu, zastaví lhůtu. Interní přeposlání se nepočítá. */
async function detectReply(q: Q, now: Date, mb: MailboxRef, m: MailMessage): Promise<string> {
  let hit = 0;
  for (const rcpt of m.to.map((x) => x.toLowerCase())) {
    const [lead] = await q.query(
      `SELECT * FROM leads WHERE tenant_id=$1 AND lower(contact_email)=$2 AND status IN ('new','unassigned','claimed')
         AND received_at <= $3 ORDER BY received_at DESC LIMIT 1`, [mb.tenant_id, rcpt, m.receivedAt]);
    if (!lead) continue;
    await markResponded(q, now, lead, mb.user_id, 'answered', 'reply_detected', { subject: m.subject, to: rcpt }, m.receivedAt);
    hit++;
  }
  return hit ? 'reply' : 'ignored';
}

/** Jeden průchod synchronizace schránky. Kurzor se uloží až po zpracování všech zpráv. */
export async function syncMailbox(db: Db, provider: { fetchChanges: Function }, now: Date, mb: MailboxRef) {
  try {
    const { messages, nextCursor } = await provider.fetchChanges(mb);
    for (const m of messages) await db.tx((q) => ingestMessage(q, now, mb, m));
    await db.query(`UPDATE mailboxes SET cursor=$2, last_sync_ok_at=$3, last_error=NULL WHERE id=$1`, [mb.id, nextCursor, now]);
  } catch (e: any) {
    await db.query(`UPDATE mailboxes SET last_error=$2 WHERE id=$1`, [mb.id, String(e.message)]);
  }
}
