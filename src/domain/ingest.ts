import type { Db, Q } from '../db.js';
import type { MailMessage, MailboxRef } from '../providers/types.js';
import { parseForm } from './parsing.js';
import { appendCustomerMessage, audit, createLead, markResponded, reopen } from './leads.js';
import { htmlToText, looksLikeHtml } from './text.js';

/**
 * Zpracování jedné zprávy v jedné transakci (volající ji obalí):
 * uložení originálu (unikátní klíč schránka+ID), vznik leadu, detekce odpovědi.
 * Opakované zpracování téže zprávy nic nezmění → „alespoň jednou" + idempotence.
 */
export async function ingestMessage(q: Q, now: Date, mb: MailboxRef, m: MailMessage): Promise<string> {
  const isSent = m.folder === 'sent';
  if (!isSent && looksLikeHtml(m.body)) m = { ...m, body: htmlToText(m.body) };
  const ins = await q.query(
    `INSERT INTO raw_messages (mailbox_id, message_id, tenant_id, folder, from_addr, subject, body, received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING message_id`,
    // soukromí: u odeslaných zpráv se obsah neukládá
    [mb.id, m.id, mb.tenant_id, m.folder, m.from, m.subject, isSent ? null : m.body.slice(0, 100_000), m.receivedAt]);
  if (ins.length === 0) return 'duplicate';

  if (isSent) return detectReply(q, now, mb, m);

  // zpráva už lead vytvořila (opakované stažení po smazání surové zprávy retencí)
  if ((await q.query(`SELECT 1 FROM leads WHERE tenant_id=$1 AND dedupe_key=$2`, [mb.tenant_id, `msg:${mb.id}:${m.id}`])).length) return 'duplicate';

  // zákazník píše znovu k již zodpovězené poptávce
  const sender = m.from.toLowerCase();
  const [answered] = await q.query(
    `SELECT * FROM leads WHERE tenant_id=$1 AND lower(contact_email)=$2 AND status='answered' AND first_response_at < $3
       ORDER BY received_at DESC LIMIT 1`, [mb.tenant_id, sender, m.receivedAt]);
  if (answered) { await reopen(q, now, answered, m.receivedAt); return 'reopened'; }
  // zákazník píše znovu k poptávce, na kterou se zatím nereagovalo (nebo je převzatá) → žádná duplicita
  const [open] = await q.query(
    `SELECT * FROM leads WHERE tenant_id=$1 AND lower(contact_email)=$2 AND status IN ('new','unassigned','claimed')
       AND received_at <= $3 AND received_at > $4 ORDER BY received_at DESC LIMIT 1`,
    [mb.tenant_id, sender, m.receivedAt, new Date(+m.receivedAt - 30 * 86400_000)]);
  if (open) { await appendCustomerMessage(q, now, open, m.subject, m.receivedAt); return 'appended'; }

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
  if (hit) return 'reply';
  return (await detectInternalForward(q, now, mb, m)) ? 'forwarded' : 'ignored';
}

const normSubject = (s: string) => s.replace(/^\s*((re|fw|fwd|tr|odp|vs|aw|wg)\s*(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();

/** Přeposlání poptávky kolegovi lhůtu nezastaví, ale zapíše se do historie (shoda předmětu a interní příjemce). */
async function detectInternalForward(q: Q, now: Date, mb: MailboxRef, m: MailMessage): Promise<boolean> {
  const subj = normSubject(m.subject);
  if (subj.length < 5 || !m.to.length) return false;
  const internal = await q.query(`SELECT id FROM users WHERE tenant_id=$1 AND lower(email) = ANY($2)`, [mb.tenant_id, m.to.map((x) => x.toLowerCase())]);
  if (!internal.length) return false;
  const [lead] = await q.query(
    `SELECT * FROM leads WHERE tenant_id=$1 AND status IN ('new','unassigned','claimed') AND lower(subject)=$2 AND received_at <= $3
       ORDER BY received_at DESC LIMIT 1`, [mb.tenant_id, subj, m.receivedAt]);
  if (!lead) return false;
  await audit(q, lead.tenant_id, lead.id, now, mb.user_id ?? 'system', 'forwarded', { to: internal.map((u) => u.id) });
  return true;
}

const LEASE_MS = 2 * 60_000, MAX_BACKOFF_MS = 15 * 60_000;

/**
 * Jeden průchod synchronizace schránky. Nájem (lease) zajistí, že jednu schránku čte vždy jen jeden worker;
 * po chybě se další pokus odkládá exponenciálně (30 s … 15 min), u limitu poskytovatele (429) podle Retry-After.
 * Kurzor se ukládá až po zpracování všech zpráv.
 */
export async function syncMailbox(db: Db, provider: { fetchChanges: Function }, now: Date, mb: MailboxRef): Promise<'ok' | 'error' | 'skipped'> {
  const got = await db.query(
    `UPDATE mailboxes SET lease_until=$2 WHERE id=$1 AND active AND (lease_until IS NULL OR lease_until<=$3) AND (next_sync_at IS NULL OR next_sync_at<=$3) RETURNING *`,
    [mb.id, new Date(+now + LEASE_MS), now]);
  if (!got.length) return 'skipped';
  const box = got[0];
  try {
    const { messages, nextCursor } = await provider.fetchChanges(box);
    for (const m of messages) await db.tx((q) => ingestMessage(q, now, box, m));
    await db.query(`UPDATE mailboxes SET cursor=$2, last_sync_ok_at=$3, last_error=NULL, fail_count=0, next_sync_at=NULL, lease_until=NULL WHERE id=$1`, [mb.id, nextCursor, now]);
    return 'ok';
  } catch (e: any) {
    const fails = (box.fail_count ?? 0) + 1;
    const retryAfter = Number(e?.retryAfterSec ?? String(e?.message).match(/zkusit za (\d+) s/)?.[1]);
    const wait = Math.min(Number.isFinite(retryAfter) ? retryAfter * 1000 : 30_000 * 2 ** (fails - 1), MAX_BACKOFF_MS);
    await db.query(`UPDATE mailboxes SET last_error=$2, fail_count=$3, next_sync_at=$4, lease_until=NULL WHERE id=$1`,
      [mb.id, String(e?.message ?? e).slice(0, 500), fails, new Date(+now + wait)]);
    console.error(`[sync] ${box.address}: ${String(e?.message ?? e).slice(0, 200)}`);
    return 'error';
  }
}
