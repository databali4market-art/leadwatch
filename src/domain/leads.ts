
import type { Q } from '../db.js';
import { addBusinessMinutes, type SlaHours } from './sla.js';
import { route } from './routing.js';
import { enqueue } from './notifier.js';
import { enqueueWebhooks } from './outbound.js';

export const id = () => globalThis.crypto.randomUUID();
export type Status = 'new' | 'unassigned' | 'claimed' | 'answered' | 'won' | 'lost' | 'spam';
export const OPEN: Status[] = ['new', 'unassigned'];
export const CLOSED: Status[] = ['won', 'lost', 'spam'];

export async function audit(q: Q, tenantId: string, leadId: string, at: Date, actor: string, type: string, data: object = {}) {
  await q.query(`INSERT INTO lead_events (id, lead_id, tenant_id, at, actor, type, data) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [id(), leadId, tenantId, at, actor, type, JSON.stringify(data)]);
  await enqueueWebhooks(q, at, tenantId, leadId, type, actor, data);
}

export async function loadPolicy(q: Q, policyId: string, tz: string) {
  const [p] = await q.query(`SELECT * FROM sla_policies WHERE id=$1`, [policyId]);
  const hours: SlaHours = { tz, openMin: p.open_min, closeMin: p.close_min, workdays: p.workdays, always: p.always };
  return { hours, steps: p.steps as { afterMin: number; target: 'owner' | 'manager' | 'account_owner' }[] };
}

export function nextEscalationAt(startedAt: Date, steps: { afterMin: number }[], step: number, hours: SlaHours) {
  return step < steps.length ? addBusinessMinutes(startedAt, steps[step].afterMin, hours) : null;
}

export interface NewLead {
  tenantId: string; source: 'email' | 'webhook'; dedupeKey: string; receivedAt: Date;
  name?: string; email?: string; phone?: string; subject?: string; message?: string;
  fields?: Record<string, string>; parseStatus?: string;
}

/** Vytvoří lead; stejný zákazník v okně 10 minut přes e-mail i webhook se sloučí. */
export async function createLead(q: Q, now: Date, n: NewLead): Promise<'created' | 'duplicate' | 'merged'> {
  const [dupe] = await q.query(`SELECT 1 FROM leads WHERE tenant_id=$1 AND dedupe_key=$2`, [n.tenantId, n.dedupeKey]);
  if (dupe) return 'duplicate';

  if (n.email) {
    const [same] = await q.query(
      `SELECT * FROM leads WHERE tenant_id=$1 AND lower(contact_email)=$2 AND source<>$3
         AND received_at BETWEEN $4 AND $5 ORDER BY received_at LIMIT 1`,
      [n.tenantId, n.email, n.source, new Date(+n.receivedAt - 600_000), new Date(+n.receivedAt + 600_000)]);
    if (same) {
      await q.query(
        `UPDATE leads SET contact_name=coalesce(contact_name,$2), contact_phone=coalesce(contact_phone,$3),
           message=coalesce(message,$4), fields = fields || $5::jsonb, updated_at=$6 WHERE id=$1`,
        [same.id, n.name ?? null, n.phone ?? null, n.message ?? null, JSON.stringify(n.fields ?? {}), now]);
      await audit(q, n.tenantId, same.id, now, 'system', 'merged', { source: n.source, dedupeKey: n.dedupeKey });
      return 'merged';
    }
  }

  const [tenant] = await q.query(`SELECT * FROM tenants WHERE id=$1`, [n.tenantId]);
  // směruje se podle předmětu, zprávy a polí formuláře, ne podle kontaktu (jinak by „nov" chytlo zákazníka Nováka)
  const contact = new Set([n.name, n.email, n.phone].filter(Boolean).map((x) => x!.toLowerCase()));
  const extra = Object.values(n.fields ?? {}).filter((v) => !contact.has(v.toLowerCase()) && !/@/.test(v));
  const r = await route(q, n.tenantId, `${n.subject ?? ''}\n${n.message ?? ''}\n${extra.join('\n')}`);
  const policyId = r.policyId ?? (await defaultPolicy(q, n.tenantId));
  const { hours, steps } = await loadPolicy(q, policyId, tenant.tz);
  const leadId = id();
  const status: Status = r.assigneeId ? 'new' : 'unassigned';
  await q.query(
    `INSERT INTO leads (id, tenant_id, status, contact_name, contact_email, contact_phone, subject, message, fields,
       department, owner_id, policy_id, parse_status, source, dedupe_key, received_at, sla_started_at,
       escalation_step, next_escalation_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$16,0,$17,$18,$18)`,
    [leadId, n.tenantId, status, n.name ?? null, n.email ?? null, n.phone ?? null, n.subject ?? null, n.message ?? null,
      JSON.stringify(n.fields ?? {}), r.department, r.assigneeId, policyId, n.parseStatus ?? 'ok', n.source, n.dedupeKey,
      n.receivedAt, nextEscalationAt(n.receivedAt, steps, 0, hours), now]);
  await audit(q, n.tenantId, leadId, now, 'system', 'created', { source: n.source, parse: n.parseStatus ?? 'ok' });
  await audit(q, n.tenantId, leadId, now, 'system', r.assigneeId ? 'assigned' : 'unassigned',
    { rule: r.ruleName, department: r.department, owner: r.assigneeId });

  const who = r.assigneeId ? [r.assigneeId] : await managersOf(q, n.tenantId);
  const label = n.name ?? n.email ?? 'neznámý zákazník';
  for (const uid of who) {
    await enqueue(q, now, { tenantId: n.tenantId, userId: uid, leadId, kind: 'new_lead',
      subject: r.assigneeId ? `Nová poptávka: ${label}` : `Nepřiřazená poptávka: ${label}`,
      body: `${n.subject ?? ''}\n${n.message ?? ''}` });
  }
  return 'created';
}

async function defaultPolicy(q: Q, tenantId: string): Promise<string> {
  const [p] = await q.query(`SELECT id FROM sla_policies WHERE tenant_id=$1 ORDER BY active DESC, id LIMIT 1`, [tenantId]);
  if (!p) throw new Error(`klient ${tenantId} nemá žádnou SLA politiku`);
  return p.id;
}

/** Vedoucí a majitelé (aktivní). */
export async function managersOf(q: Q, tenantId: string): Promise<string[]> {
  const rows = await q.query(`SELECT id FROM users WHERE tenant_id=$1 AND active AND role IN ('manager','owner') ORDER BY role DESC, id`, [tenantId]);
  return rows.map((r) => r.id);
}

/** Zastaví lhůtu a zapíše reakci. */
export async function markResponded(q: Q, now: Date, lead: any, by: string | null, status: 'claimed' | 'answered', type: string, data: object, at = now) {
  await q.query(
    `UPDATE leads SET status=$2, next_escalation_at=NULL, first_response_at=coalesce(first_response_at,$3),
       responded_by=coalesce(responded_by,$4), owner_id=coalesce(owner_id,$4), updated_at=$5 WHERE id=$1`,
    [lead.id, status, at, by, now]);
  await audit(q, lead.tenant_id, lead.id, now, by ?? 'system', type, data);
}

/** Zákazník napsal další zprávu k poptávce, na kterou se ještě nereagovalo: nevzniká duplicita, jen záznam v historii. */
export async function appendCustomerMessage(q: Q, now: Date, lead: any, subject: string, at: Date) {
  await q.query(`UPDATE leads SET updated_at=$2 WHERE id=$1`, [lead.id, now]);
  await audit(q, lead.tenant_id, lead.id, now, 'system', 'customer_message', { subject: subject.slice(0, 300), at });
}

/** Zákazník píše znovu po odpovědi: lhůta běží od začátku (FR-12). */
export async function reopen(q: Q, now: Date, lead: any, at: Date) {
  const [tenant] = await q.query(`SELECT * FROM tenants WHERE id=$1`, [lead.tenant_id]);
  const { hours, steps } = await loadPolicy(q, lead.policy_id, tenant.tz);
  await q.query(`UPDATE leads SET status=$2, sla_started_at=$3, escalation_step=0, next_escalation_at=$4, updated_at=$5 WHERE id=$1`,
    [lead.id, lead.owner_id ? 'new' : 'unassigned', at, nextEscalationAt(at, steps, 0, hours), now]);
  await q.query(`DELETE FROM escalations WHERE lead_id=$1`, [lead.id]);
  await audit(q, lead.tenant_id, lead.id, now, 'system', 'reopened', { reason: 'customer_wrote_again' });
}

// ---- Akce uživatele (API) ----
export interface Actor { id: string; tenant_id: string; role: 'owner' | 'manager' | 'agent' }
export class Forbidden extends Error {}
export class NotFound extends Error {}
export class BadRequest extends Error {}

async function getLead(q: Q, a: Actor, leadId: string) {
  const [l] = await q.query(`SELECT * FROM leads WHERE id=$1 AND tenant_id=$2`, [leadId, a.tenant_id]);
  if (!l) throw new NotFound('lead');
  return l;
}
const isMgr = (a: Actor) => a.role !== 'agent';

export async function claim(q: Q, now: Date, a: Actor, leadId: string) {
  const l = await getLead(q, a, leadId);
  if (!isMgr(a) && l.owner_id && l.owner_id !== a.id) throw new Forbidden('cizí poptávka');
  if (!OPEN.includes(l.status)) return l;
  await markResponded(q, now, l, a.id, 'claimed', 'claimed', {});
  await q.query(`UPDATE leads SET owner_id=$2 WHERE id=$1`, [l.id, a.id]);
}

export async function respond(q: Q, now: Date, a: Actor, leadId: string, channel: string, note?: string) {
  const l = await getLead(q, a, leadId);
  if (!isMgr(a) && l.owner_id && l.owner_id !== a.id) throw new Forbidden('cizí poptávka');
  if (CLOSED.includes(l.status)) { // uzavřenou poptávku zápis kontaktu znovu neotevře, jen se zapíše do historie
    await audit(q, l.tenant_id, l.id, now, a.id, 'responded', { channel, note });
    return;
  }
  await markResponded(q, now, l, a.id, 'answered', 'responded', { channel, note });
}

export async function assign(q: Q, now: Date, a: Actor, leadId: string, userId: string) {
  if (!isMgr(a)) throw new Forbidden('jen vedoucí');
  const l = await getLead(q, a, leadId);
  const [u] = await q.query(`SELECT id FROM users WHERE id=$1 AND tenant_id=$2 AND active`, [userId, a.tenant_id]);
  if (!u) throw new NotFound('user');
  if (l.owner_id === userId) return;
  await q.query(`UPDATE leads SET owner_id=$2, status=CASE WHEN status='unassigned' THEN 'new' ELSE status END, updated_at=$3 WHERE id=$1`, [l.id, userId, now]);
  await audit(q, a.tenant_id, l.id, now, a.id, 'assigned', { owner: userId, by: 'manual' });
  await enqueue(q, now, { tenantId: a.tenant_id, userId, leadId: l.id, kind: 'new_lead',
    subject: `Přiřazena poptávka: ${l.contact_name ?? l.contact_email ?? ''}`, body: l.message ?? '' });
}

export async function close(q: Q, now: Date, a: Actor, leadId: string, outcome: 'won' | 'lost' | 'spam') {
  const l = await getLead(q, a, leadId);
  if (!isMgr(a) && l.owner_id !== a.id) throw new Forbidden('cizí poptávka');
  if (l.status === outcome) return;
  await q.query(`UPDATE leads SET status=$2, next_escalation_at=NULL, owner_id=coalesce(owner_id,$4), updated_at=$3 WHERE id=$1`, [l.id, outcome, now, a.id]);
  await audit(q, a.tenant_id, l.id, now, a.id, 'closed', { outcome });
}

export async function note(q: Q, now: Date, a: Actor, leadId: string, text: string) {
  const l = await getLead(q, a, leadId);
  if (!isMgr(a) && l.owner_id && l.owner_id !== a.id) throw new Forbidden('cizí poptávka');
  const t = text.trim();
  if (!t || t.length > 2000) throw new BadRequest('poznámka musí mít 1–2000 znaků');
  await audit(q, a.tenant_id, l.id, now, a.id, 'note', { text: t });
}

export async function tenantAudit(q: Q, tenantId: string, now: Date, actor: string, type: string, data: object = {}) {
  await q.query(`INSERT INTO tenant_audit (id, tenant_id, at, actor, type, data) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`, [id(), tenantId, now, actor, type, JSON.stringify(data)]);
}

/** GDPR: export všech údajů o jednom leadu (jen majitel účtu). Záznam o exportu bez osobních údajů jde do tenant_audit. */
export async function exportLead(q: Q, now: Date, a: Actor, leadId: string) {
  if (a.role !== 'owner') throw new Forbidden('jen majitel účtu');
  const l = await getLead(q, a, leadId);
  const events = await q.query(`SELECT at, actor, type, data FROM lead_events WHERE lead_id=$1 ORDER BY at, id`, [l.id]);
  const keys = [l.dedupe_key, ...events.filter((e) => e.type === 'merged').map((e) => e.data.dedupeKey)];
  const raw = (await Promise.all(keys.filter((k) => k?.startsWith('msg:')).map(async (k) => {
    const [, mb, ...rest] = k.split(':');
    return q.query(`SELECT mailbox_id, message_id, folder, from_addr, subject, body, received_at FROM raw_messages WHERE mailbox_id=$1 AND message_id=$2`, [mb, rest.join(':')]);
  }))).flat();
  await tenantAudit(q, a.tenant_id, now, a.id, 'lead_exported', { leadId: l.id });
  return { exportedAt: now, lead: l, events, rawMessages: raw };
}

/** GDPR: smazání leadu a všeho, co se k němu váže (události, upozornění, fronta webhooků, surové zprávy). */
export async function eraseLead(q: Q, now: Date, a: Actor, leadId: string) {
  if (a.role !== 'owner') throw new Forbidden('jen majitel účtu');
  const l = await getLead(q, a, leadId);
  const evs = await q.query(`SELECT data FROM lead_events WHERE lead_id=$1 AND type='merged'`, [l.id]);
  for (const k of [l.dedupe_key, ...evs.map((e) => e.data.dedupeKey)]) {
    if (!k?.startsWith('msg:')) continue;
    const [, mb, ...rest] = k.split(':');
    await q.query(`DELETE FROM raw_messages WHERE mailbox_id=$1 AND message_id=$2`, [mb, rest.join(':')]);
  }
  await q.query(`DELETE FROM webhook_deliveries WHERE lead_id=$1`, [l.id]);
  await q.query(`DELETE FROM notifications WHERE lead_id=$1`, [l.id]);
  await q.query(`DELETE FROM escalations WHERE lead_id=$1`, [l.id]);
  await q.query(`DELETE FROM lead_events WHERE lead_id=$1`, [l.id]);
  await q.query(`DELETE FROM leads WHERE id=$1`, [l.id]);
  await tenantAudit(q, a.tenant_id, now, a.id, 'lead_erased', { leadId: l.id });
}
