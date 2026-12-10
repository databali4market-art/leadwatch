import { z } from 'zod';
import type { Db } from './db.js';
import { sha256hex } from './crypto.js';

const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const uniqueIds = (xs: { id: string }[]) => new Set(xs.map((x) => x.id)).size === xs.length;

export const ConfigSchema = z.object({
  tenant: z.object({
    id: z.string().min(1), name: z.string().min(1),
    tz: z.string().default('Europe/Prague').refine(validTz, 'neznámá časová zóna (např. Europe/Prague)'),
    retentionDays: z.number().int().min(1).nullish(),
  }),
  users: z.array(z.object({
    id: z.string().min(1), name: z.string().min(1), email: z.string().email(),
    role: z.enum(['owner', 'manager', 'agent']), managerId: z.string().nullish(),
  })).min(1).refine(uniqueIds, 'duplicitní id uživatele')
    .refine((us) => us.some((u) => u.role === 'owner'), 'chybí uživatel s rolí owner (poslední stupeň eskalace)')
    .refine((us) => new Set(us.map((u) => u.email.toLowerCase())).size === us.length, 'duplicitní e-mail uživatele'),
  slaPolicies: z.array(z.object({
    id: z.string().min(1), name: z.string().min(1),
    openMin: z.number().int().min(0).max(1440).default(480), closeMin: z.number().int().min(0).max(1440).default(1020),
    workdays: z.array(z.number().int().min(1).max(7)).min(1).default([1, 2, 3, 4, 5]), always: z.boolean().default(false),
    steps: z.array(z.object({ afterMin: z.number().int().min(1), target: z.enum(['owner', 'manager', 'account_owner']) })).min(1)
      .refine((s) => s.every((x, i) => i === 0 || x.afterMin > s[i - 1].afterMin), 'kroky eskalace musí mít rostoucí afterMin'),
  }).refine((p) => p.always || p.openMin < p.closeMin, 'openMin musí být před closeMin'))
    .min(1, 'je potřeba aspoň jedna SLA politika').refine(uniqueIds, 'duplicitní id SLA politiky'),
  routingRules: z.array(z.object({
    id: z.string().min(1), priority: z.number(), name: z.string().min(1), contains: z.array(z.string().min(1)).default([]),
    department: z.string().nullish(), assigneeIds: z.array(z.string()).default([]), policyId: z.string().nullish(),
  })).default([]).refine(uniqueIds, 'duplicitní id pravidla'),
  mailboxes: z.array(z.object({
    id: z.string().min(1), provider: z.enum(['graph', 'gmail']), address: z.string().email(), purpose: z.enum(['intake', 'agent']),
    userId: z.string().nullish(), silenceHours: z.number().int().min(1).nullish(),
  })).refine(uniqueIds, 'duplicitní id schránky'),
  intakeSources: z.array(z.object({
    id: z.string().min(1), name: z.string().min(1),
    token: z.string().min(16, 'token webhooku musí mít aspoň 16 znaků'), hmacSecret: z.string().min(16).nullish(),
  })).default([]).refine(uniqueIds, 'duplicitní id zdroje')
    .refine((xs) => new Set(xs.map((x) => x.token)).size === xs.length, 'dva zdroje mají stejný token'),
  webhooks: z.array(z.object({
    id: z.string().min(1), url: z.string().url().refine((u) => u.startsWith('https://') || u.startsWith('http://localhost'), 'odchozí webhook musí být https'),
    secret: z.string().min(16).nullish(), events: z.array(z.string()).default([]),
  })).default([]).refine(uniqueIds, 'duplicitní id webhooku'),
}).superRefine((c, ctx) => {
  // vazby mezi položkami: překlep v id by jinak tiše vypnul přiřazování nebo eskalace
  const users = new Set(c.users.map((u) => u.id)), policies = new Set(c.slaPolicies.map((p) => p.id));
  const bad = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  c.users.forEach((u, i) => { if (u.managerId && !users.has(u.managerId)) bad(['users', i, 'managerId'], `neznámý uživatel „${u.managerId}"`); });
  c.routingRules.forEach((r, i) => {
    r.assigneeIds.forEach((a, j) => { if (!users.has(a)) bad(['routingRules', i, 'assigneeIds', j], `neznámý uživatel „${a}"`); });
    if (r.policyId && !policies.has(r.policyId)) bad(['routingRules', i, 'policyId'], `neznámá SLA politika „${r.policyId}"`);
  });
  c.mailboxes.forEach((m, i) => {
    if (m.userId && !users.has(m.userId)) bad(['mailboxes', i, 'userId'], `neznámý uživatel „${m.userId}"`);
    if (m.purpose === 'intake' && m.userId) bad(['mailboxes', i, 'userId'], 'schránka intake nepatří konkrétnímu uživateli');
  });
});
export type Config = z.infer<typeof ConfigSchema>;

/** Čitelný výpis chyb konfigurace (pro start aplikace). */
export function formatConfigError(e: unknown): string {
  if (!(e instanceof z.ZodError)) return String((e as any)?.message ?? e);
  return 'Chyba v konfiguraci:\n' + e.issues.map((i) => `  • ${i.path.join('.') || '(kořen)'}: ${i.message}`).join('\n');
}

/**
 * Idempotentně zapíše konfiguraci do databáze (kurzory schránek a data zůstanou).
 * Položky, které z konfigurace zmizely:
 *  - uživatelé, schránky, SLA politiky se deaktivují (kvůli historii leadů): deaktivovaný uživatel se nepřihlásí,
 *    nedostává upozornění a nepřiřazují se mu poptávky; deaktivovaná schránka se nečte,
 *  - pravidla, zdroje webhooků (tokeny) a odchozí webhooky se smažou, aby přestaly platit.
 */
export async function loadConfig(db: Db, raw: unknown): Promise<Config> {
  const c = ConfigSchema.parse(raw);
  await db.tx(async (q) => {
    const t = c.tenant;
    await q.query(`INSERT INTO tenants (id,name,tz,retention_days) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET name=$2, tz=$3, retention_days=$4`, [t.id, t.name, t.tz, t.retentionDays ?? null]);
    for (const u of c.users)
      await q.query(`INSERT INTO users (id,tenant_id,name,email,role,active) VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT (id) DO UPDATE SET name=$3, email=$4, role=$5, active=true`, [u.id, t.id, u.name, u.email.toLowerCase(), u.role]);
    for (const u of c.users) await q.query(`UPDATE users SET manager_id=$2 WHERE id=$1`, [u.id, u.managerId ?? null]);
    for (const p of c.slaPolicies)
      await q.query(`INSERT INTO sla_policies (id,tenant_id,name,open_min,close_min,workdays,always,steps,active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,true)
        ON CONFLICT (id) DO UPDATE SET name=$3, open_min=$4, close_min=$5, workdays=$6, always=$7, steps=$8::jsonb, active=true`,
        [p.id, t.id, p.name, p.openMin, p.closeMin, p.workdays, p.always, JSON.stringify(p.steps)]);
    for (const r of c.routingRules)
      await q.query(`INSERT INTO routing_rules (id,tenant_id,priority,name,contains,department,assignee_ids,policy_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (id) DO UPDATE SET priority=$3, name=$4, contains=$5, department=$6, assignee_ids=$7, policy_id=$8`,
        [r.id, t.id, r.priority, r.name, r.contains, r.department ?? null, r.assigneeIds, r.policyId ?? null]);
    for (const m of c.mailboxes)
      await q.query(`INSERT INTO mailboxes (id,tenant_id,provider,address,purpose,user_id,silence_hours,active) VALUES ($1,$2,$3,$4,$5,$6,$7,true)
        ON CONFLICT (id) DO UPDATE SET provider=$3, address=$4, purpose=$5, user_id=$6, silence_hours=$7, active=true,
          -- jiná adresa nebo poskytovatel = jiný kurzor; starý by ukazoval do cizí schránky
          cursor=CASE WHEN mailboxes.address<>$4 OR mailboxes.provider<>$3 OR mailboxes.purpose<>$5 THEN NULL ELSE mailboxes.cursor END`,
        [m.id, t.id, m.provider, m.address.toLowerCase(), m.purpose, m.userId ?? null, m.silenceHours ?? null]);
    for (const s of c.intakeSources)
      await q.query(`INSERT INTO intake_sources (id,tenant_id,name,token_hash,hmac_secret) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$3, token_hash=$4, hmac_secret=$5`, [s.id, t.id, s.name, await sha256hex(s.token), s.hmacSecret ?? null]);
    for (const w of c.webhooks)
      await q.query(`INSERT INTO webhook_endpoints (id,tenant_id,url,secret,events) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET url=$3, secret=$4, events=$5`, [w.id, t.id, w.url, w.secret ?? null, w.events]);

    // odebrané položky
    const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
    await q.query(`UPDATE users SET active=false WHERE tenant_id=$1 AND NOT (id = ANY($2))`, [t.id, ids(c.users)]);
    await q.query(`UPDATE mailboxes SET active=false, lease_until=NULL WHERE tenant_id=$1 AND NOT (id = ANY($2))`, [t.id, ids(c.mailboxes)]);
    await q.query(`UPDATE sla_policies SET active=false WHERE tenant_id=$1 AND NOT (id = ANY($2))`, [t.id, ids(c.slaPolicies)]);
    await q.query(`DELETE FROM routing_rules WHERE tenant_id=$1 AND NOT (id = ANY($2))`, [t.id, ids(c.routingRules)]);
    await q.query(`DELETE FROM intake_sources WHERE tenant_id=$1 AND NOT (id = ANY($2))`, [t.id, ids(c.intakeSources)]);
    await q.query(`DELETE FROM webhook_deliveries WHERE tenant_id=$1 AND status='pending' AND NOT (endpoint_id = ANY($2))`, [t.id, ids(c.webhooks)]);
    await q.query(`DELETE FROM webhook_endpoints WHERE tenant_id=$1 AND NOT (id = ANY($2))`, [t.id, ids(c.webhooks)]);
    // neodeslaná upozornění deaktivovaným uživatelům se už neposílají
    await q.query(`UPDATE notifications SET status='skipped' WHERE status='pending' AND user_id IN (SELECT id FROM users WHERE tenant_id=$1 AND NOT active)`, [t.id]);
  });
  return c;
}
