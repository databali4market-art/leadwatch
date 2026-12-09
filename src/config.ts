import { z } from 'zod';
import type { Db } from './db.js';
import { sha256hex } from './crypto.js';

export const ConfigSchema = z.object({
  tenant: z.object({ id: z.string(), name: z.string(), tz: z.string().default('Europe/Prague'), retentionDays: z.number().int().min(1).nullish() }),
  users: z.array(z.object({ id: z.string(), name: z.string(), email: z.string().email(), role: z.enum(['owner', 'manager', 'agent']), managerId: z.string().nullish() })),
  slaPolicies: z.array(z.object({
    id: z.string(), name: z.string(), openMin: z.number().default(480), closeMin: z.number().default(1020),
    workdays: z.array(z.number()).default([1, 2, 3, 4, 5]), always: z.boolean().default(false),
    steps: z.array(z.object({ afterMin: z.number(), target: z.enum(['owner', 'manager', 'account_owner']) })).min(1),
  })),
  routingRules: z.array(z.object({ id: z.string(), priority: z.number(), name: z.string(), contains: z.array(z.string()).default([]), department: z.string().nullish(), assigneeIds: z.array(z.string()).default([]), policyId: z.string().nullish() })).default([]),
  mailboxes: z.array(z.object({ id: z.string(), provider: z.enum(['graph', 'gmail']), address: z.string(), purpose: z.enum(['intake', 'agent']), userId: z.string().nullish(), silenceHours: z.number().int().min(1).nullish() })),
  intakeSources: z.array(z.object({ id: z.string(), name: z.string(), token: z.string().min(16, 'token webhooku musí mít aspoň 16 znaků'), hmacSecret: z.string().min(16).nullish() })).default([]),
  webhooks: z.array(z.object({ id: z.string(), url: z.string().url(), secret: z.string().min(16).nullish(), events: z.array(z.string()).default([]) })).default([]),
});
export type Config = z.infer<typeof ConfigSchema>;

/** Idempotentně zapíše konfiguraci do databáze (kurzory schránek a data zůstanou). Odstraněné položky se nemažou. */
export async function loadConfig(db: Db, raw: unknown): Promise<Config> {
  const c = ConfigSchema.parse(raw);
  await db.tx(async (q) => {
    const t = c.tenant;
    await q.query(`INSERT INTO tenants (id,name,tz,retention_days) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET name=$2, tz=$3, retention_days=$4`, [t.id, t.name, t.tz, t.retentionDays ?? null]);
    for (const u of c.users)
      await q.query(`INSERT INTO users (id,tenant_id,name,email,role) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$3, email=$4, role=$5`, [u.id, t.id, u.name, u.email, u.role]);
    for (const u of c.users) await q.query(`UPDATE users SET manager_id=$2 WHERE id=$1`, [u.id, u.managerId ?? null]);
    for (const p of c.slaPolicies)
      await q.query(`INSERT INTO sla_policies (id,tenant_id,name,open_min,close_min,workdays,always,steps) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
        ON CONFLICT (id) DO UPDATE SET name=$3, open_min=$4, close_min=$5, workdays=$6, always=$7, steps=$8::jsonb`,
        [p.id, t.id, p.name, p.openMin, p.closeMin, p.workdays, p.always, JSON.stringify(p.steps)]);
    for (const r of c.routingRules)
      await q.query(`INSERT INTO routing_rules (id,tenant_id,priority,name,contains,department,assignee_ids,policy_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (id) DO UPDATE SET priority=$3, name=$4, contains=$5, department=$6, assignee_ids=$7, policy_id=$8`,
        [r.id, t.id, r.priority, r.name, r.contains, r.department ?? null, r.assigneeIds, r.policyId ?? null]);
    for (const m of c.mailboxes)
      await q.query(`INSERT INTO mailboxes (id,tenant_id,provider,address,purpose,user_id,silence_hours) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (id) DO UPDATE SET provider=$3, address=$4, purpose=$5, user_id=$6, silence_hours=$7`, [m.id, t.id, m.provider, m.address.toLowerCase(), m.purpose, m.userId ?? null, m.silenceHours ?? null]);
    for (const s of c.intakeSources)
      await q.query(`INSERT INTO intake_sources (id,tenant_id,name,token_hash,hmac_secret) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$3, token_hash=$4, hmac_secret=$5`, [s.id, t.id, s.name, await sha256hex(s.token), s.hmacSecret ?? null]);
    for (const w of c.webhooks)
      await q.query(`INSERT INTO webhook_endpoints (id,tenant_id,url,secret,events) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET url=$3, secret=$4, events=$5`, [w.id, t.id, w.url, w.secret ?? null, w.events]);
  });
  return c;
}
