import type { Q } from '../db.js';

export interface Routed { department: string | null; assigneeId: string | null; policyId: string | null; ruleName: string | null }

/** První shodná pravidlo (podle priority); řešitel = nejméně vytížený z kandidátů. */
export async function route(q: Q, tenantId: string, text: string): Promise<Routed> {
  const rules = await q.query(`SELECT * FROM routing_rules WHERE tenant_id=$1 ORDER BY priority, id`, [tenantId]);
  const hay = text.toLowerCase();
  for (const r of rules) {
    const hit = r.contains.length === 0 || r.contains.some((w: string) => hay.includes(w.toLowerCase()));
    if (!hit) continue;
    let assignee: string | null = null;
    if (r.assignee_ids.length) {
      const load = await q.query(
        `SELECT owner_id, count(*)::int AS n FROM leads WHERE tenant_id=$1 AND status IN ('new','unassigned','claimed') AND owner_id = ANY($2) GROUP BY owner_id`,
        [tenantId, r.assignee_ids]);
      const n = new Map<string, number>(load.map((x) => [x.owner_id, x.n]));
      assignee = [...r.assignee_ids].sort((a: string, b: string) => (n.get(a) ?? 0) - (n.get(b) ?? 0))[0];
    }
    return { department: r.department, assigneeId: assignee, policyId: r.policy_id, ruleName: r.name };
  }
  return { department: null, assigneeId: null, policyId: null, ruleName: null };
}
