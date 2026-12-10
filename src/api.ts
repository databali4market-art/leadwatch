/** API nezávislé na HTTP serveru: běží pod Fastify (Node) i přímo v prohlížeči (GitHub Pages demo). */
import { z } from 'zod';
import type { Db } from './db.js';
import type { Clock } from './clock.js';
import { sha256hex, hmacHex, safeEqual } from './crypto.js';
import { zonedToUtc } from './domain/sla.js';
import { createLead, claim, respond, assign, close, note, exportLead, eraseLead, Forbidden, NotFound, BadRequest, type Actor } from './domain/leads.js';

export { sha256hex };

const Webhook = z.object({
  submissionId: z.string().min(1).max(200),
  name: z.string().max(200).optional(), email: z.string().email().max(320).optional(), phone: z.string().max(50).optional(),
  subject: z.string().max(500).optional(), message: z.string().max(10_000).optional(),
  fields: z.record(z.string().max(100), z.string().max(2000)).refine((o) => Object.keys(o).length <= 50, 'max 50 polí').optional(),
  submittedAt: z.string().datetime().optional(),
});

export interface ApiOpts { db: Db; clock: Clock; devAuth?: boolean; mode?: 'dev' | 'session'; dev?: { simulate: (kind: string, body: any) => Promise<any> } }
export interface ApiReq { method: string; path: string; query?: Record<string, string>; headers: Record<string, string | undefined>; body?: any; rawBody?: string }
export interface ApiRes { status: number; json: unknown }

export function createApi({ db, clock, devAuth, dev, mode = 'dev' }: ApiOpts) {
  async function actor(h: ApiReq['headers']): Promise<Actor> {
    if (!devAuth) throw new Forbidden('přihlášení není implementováno');
    const [u] = await db.query(`SELECT id, tenant_id, role FROM users WHERE id=$1 AND active`, [h['x-user-id'] ?? null]);
    if (!u) throw new Forbidden('neznámý uživatel');
    return u;
  }
  const tx = (f: (q: any, a: Actor, id: string, b: any, now: Date) => Promise<unknown>) =>
    async (r: ApiReq, m: RegExpMatchArray) => {
      const a = await actor(r.headers);
      const now = clock.now();
      await db.tx((q) => f(q, a, m[1], r.body ?? {}, now));
      return { ok: true };
    };

  const routes: [string, RegExp, (r: ApiReq, m: RegExpMatchArray) => Promise<any>][] = [
    ['POST', /^\/ingest\/([^/]+)$/, async (r, m) => {
      const [src] = await db.query(`SELECT * FROM intake_sources WHERE token_hash=$1`, [await sha256hex(m[1])]);
      if (!src) return [404, { ok: false }];
      if (src.hmac_secret) { // volitelný podpis těla: x-leadwatch-signature: sha256=<hex HMAC-SHA256>
        const given = (r.headers['x-leadwatch-signature'] ?? '').replace(/^sha256=/, '');
        const want = await hmacHex(src.hmac_secret, r.rawBody ?? JSON.stringify(r.body ?? {}));
        if (!safeEqual(given, want)) return [401, { ok: false, error: 'neplatný podpis' }];
      }
      const p = Webhook.safeParse(r.body);
      if (!p.success) return [400, { ok: false, error: p.error.flatten() }];
      const b = p.data, now = clock.now();
      const result = await db.tx((q) => createLead(q, now, {
        tenantId: src.tenant_id, source: 'webhook', dedupeKey: `wh:${src.id}:${b.submissionId}`,
        receivedAt: b.submittedAt && +new Date(b.submittedAt) <= +now + 300_000 ? new Date(b.submittedAt) : now, name: b.name, email: b.email?.toLowerCase(),
        phone: b.phone, subject: b.subject, message: b.message, fields: b.fields,
        parseStatus: b.email || b.phone ? (b.name ? 'ok' : 'partial') : 'failed',
      }));
      return { ok: true, result };
    }],
    ['GET', /^\/api\/me$/, async (r) => {
      const a = await actor(r.headers);
      return { me: a, mode, users: await db.query(`SELECT id, name, role, active FROM users WHERE tenant_id=$1 ORDER BY active DESC, role DESC, name`, [a.tenant_id]) };
    }],
    ['GET', /^\/api\/leads$/, async (r) => {
      const a = await actor(r.headers);
      const { status } = z.object({ status: z.string().optional() }).parse(r.query ?? {});
      // otevřené poptávky vždy všechny (i staré), uzavřené jen za posledních 90 dní; víc ukazují reporty a export
      return db.query(
        `SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id=l.owner_id
          WHERE l.tenant_id=$1 AND ($2::text IS NULL OR l.status=$2)
            AND (l.status IN ('new','unassigned','claimed') OR l.received_at >= $3)
          ORDER BY (l.status IN ('new','unassigned','claimed')) DESC, l.received_at DESC LIMIT 2000`,
        [a.tenant_id, status ?? null, new Date(+clock.now() - 90 * 86400_000)]);
    }],
    ['GET', /^\/api\/leads\/([^/]+)\/events$/, async (r, m) => {
      const a = await actor(r.headers);
      return db.query(`SELECT at, actor, type, data FROM lead_events WHERE lead_id=$1 AND tenant_id=$2 ORDER BY at, (type <> 'created'), id`, [m[1], a.tenant_id]);
    }],
    ['POST', /^\/api\/leads\/([^/]+)\/claim$/, tx((q, a, id, _b, now) => claim(q, now, a, id))],
    ['POST', /^\/api\/leads\/([^/]+)\/respond$/, tx((q, a, id, b, now) => {
      const p = z.object({ channel: z.enum(['phone', 'in_person', 'other']).default('phone'), note: z.string().optional() }).parse(b);
      return respond(q, now, a, id, p.channel, p.note);
    })],
    ['POST', /^\/api\/leads\/([^/]+)\/assign$/, tx((q, a, id, b, now) => assign(q, now, a, id, z.object({ userId: z.string() }).parse(b).userId))],
    ['POST', /^\/api\/leads\/([^/]+)\/close$/, tx((q, a, id, b, now) => close(q, now, a, id, z.object({ outcome: z.enum(['won', 'lost', 'spam']) }).parse(b).outcome))],
    ['GET', /^\/api\/health$/, async (r) => {
      const a = await actor(r.headers);
      const now = clock.now();
      const boxes = await db.query(`SELECT address, purpose, last_sync_ok_at, last_error FROM mailboxes WHERE tenant_id=$1 AND active ORDER BY address`, [a.tenant_id]);
      return boxes.map((b) => ({ ...b, lagMinutes: b.last_sync_ok_at ? Math.round((+now - +b.last_sync_ok_at) / 60000) : null,
        ok: !!b.last_sync_ok_at && +now - +b.last_sync_ok_at < 15 * 60000 }));
    }],
    ['GET', /^\/api\/stats$/, async (r) => {
      const a = await actor(r.headers);
      const byStatus = await db.query(`SELECT status, count(*)::int AS n FROM leads WHERE tenant_id=$1 GROUP BY status`, [a.tenant_id]);
      const [m] = await db.query(
        `SELECT count(*)::int AS answered,
                round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_response_at - received_at)/60))::numeric, 1)::float AS median_min
           FROM leads WHERE tenant_id=$1 AND first_response_at IS NOT NULL`, [a.tenant_id]);
      const [e] = await db.query(`SELECT count(*)::int AS n FROM escalations x JOIN leads l ON l.id=x.lead_id WHERE l.tenant_id=$1`, [a.tenant_id]);
      const [c] = await db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM escalations x WHERE x.lead_id=l.id))::int AS breached FROM leads l WHERE l.tenant_id=$1`, [a.tenant_id]);
      return { byStatus, responded: m.answered, medianResponseMin: m.median_min, escalations: e.n, slaCompliance: c.total ? Math.round(100 * (1 - c.breached / c.total)) : null, now: clock.now() };
    }],
  ];
  routes.push(...([
    ['GET', /^\/healthz$/, async () => { // pro externí monitoring: worker musel proběhnout v posledních 3 minutách
      const [w] = await db.query(`SELECT last_tick_at FROM worker_state WHERE id='main'`);
      const age = w?.last_tick_at ? Math.round((+clock.now() - +w.last_tick_at) / 1000) : null;
      return age !== null && age < 180 ? { ok: true, workerAgeSec: age } : [503, { ok: false, workerAgeSec: age }];
    }],
    ['POST', /^\/api\/leads\/([^/]+)\/note$/, tx((q, a, id, b, now) => note(q, now, a, id, z.object({ text: z.string() }).parse(b).text))],
    ['GET', /^\/api\/leads\/([^/]+)\/export$/, async (r, m) => {
      const a = await actor(r.headers);
      return db.tx((q) => exportLead(q, clock.now(), a, m[1]));
    }],
    ['DELETE', /^\/api\/leads\/([^/]+)$/, tx((q, a, id, _b, now) => eraseLead(q, now, a, id))],
    ['GET', /^\/api\/reports$/, async (r) => {
      const a = await actor(r.headers);
      if (a.role === 'agent') throw new Forbidden('jen vedoucí');
      const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
      const p = z.object({ days: z.coerce.number().int().min(1).max(366).default(30), from: day.optional(), to: day.optional() }).parse(r.query ?? {});
      const [{ tz }] = await db.query(`SELECT tz FROM tenants WHERE id=$1`, [a.tenant_id]);
      const now = clock.now();
      // období: buď posledních N dní, nebo from–to (celé dny v časové zóně klienta, „to" včetně)
      const atMidnight = (d: string, plus = 0) => { const [y, m, dd] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, dd + plus)); return zonedToUtc(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), 0, tz); };
      const since = p.from ? atMidnight(p.from) : new Date(+now - p.days * 86400_000);
      const until = p.to ? atMidnight(p.to, 1) : now;
      if (+until <= +since) throw new BadRequest('konec období musí být po začátku');
      if (+until - +since > 400 * 86400_000) throw new BadRequest('období může mít nejvýš 400 dní');
      const args = [a.tenant_id, since, until];
      const base = `FROM leads l WHERE l.tenant_id=$1 AND l.received_at >= $2 AND l.received_at < $3`;
      // count(l.id) místo count(*), aby šlo použít i s LEFT JOIN (uživatel bez poptávek = 0)
      const agg = `count(l.id)::int AS total,
        count(l.id) FILTER (WHERE l.first_response_at IS NOT NULL)::int AS responded,
        count(l.id) FILTER (WHERE l.status IN ('answered','won','lost'))::int AS resolved,
        count(l.id) FILTER (WHERE l.status = 'won')::int AS won,
        count(l.id) FILTER (WHERE l.status = 'lost')::int AS lost,
        count(l.id) FILTER (WHERE l.status = 'spam')::int AS spam,
        count(l.id) FILTER (WHERE l.status = 'claimed')::int AS in_progress,
        count(l.id) FILTER (WHERE l.status IN ('new','unassigned'))::int AS waiting,
        count(l.id) FILTER (WHERE EXISTS (SELECT 1 FROM escalations e WHERE e.lead_id=l.id))::int AS breached,
        round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM l.first_response_at - l.received_at)/60))::numeric, 1)::float AS median_min,
        round((percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM l.first_response_at - l.received_at)/60))::numeric, 1)::float AS p90_min`;
      // stav „teď" (bez ohledu na období): co kdo nemá vyřešené
      const openNow = `SELECT owner_id,
          count(*) FILTER (WHERE status IN ('new','unassigned'))::int AS waiting_now,
          count(*) FILTER (WHERE status = 'claimed')::int AS in_progress_now,
          count(*) FILTER (WHERE status IN ('new','unassigned') AND (escalation_step > 0 OR next_escalation_at <= $2))::int AS overdue_now,
          min(received_at) AS oldest_open_at
        FROM leads WHERE tenant_id=$1 AND status IN ('new','unassigned','claimed') GROUP BY owner_id`;
      const nowCols = `coalesce(n.waiting_now,0) AS waiting_now, coalesce(n.in_progress_now,0) AS in_progress_now, coalesce(n.overdue_now,0) AS overdue_now, n.oldest_open_at`;
      const [total] = await db.query(`SELECT ${agg} ${base}`, args);
      const [current] = await db.query(`SELECT coalesce(sum(waiting_now),0)::int AS waiting_now, coalesce(sum(in_progress_now),0)::int AS in_progress_now,
          coalesce(sum(overdue_now),0)::int AS overdue_now, min(oldest_open_at) AS oldest_open_at FROM (${openNow}) n`, [a.tenant_id, now]);
      const people = await db.query(
        `WITH n AS (${openNow.replace('$2', '$4')})
         SELECT u.id, u.name, u.role, u.active, ${agg}, ${nowCols}
           FROM users u
           LEFT JOIN leads l ON l.owner_id=u.id AND l.tenant_id=$1 AND l.received_at >= $2 AND l.received_at < $3
           LEFT JOIN n ON n.owner_id=u.id
          WHERE u.tenant_id=$1
          GROUP BY u.id, u.name, u.role, u.active, n.waiting_now, n.in_progress_now, n.overdue_now, n.oldest_open_at
         HAVING count(l.id) > 0 OR coalesce(n.waiting_now,0) + coalesce(n.in_progress_now,0) > 0 OR (u.active AND u.role = 'agent')
          ORDER BY coalesce(n.overdue_now,0) DESC, coalesce(n.waiting_now,0) DESC, count(l.id) DESC, u.name`, [...args, now]);
      const [none] = await db.query(
        `WITH n AS (${openNow.replace('$2', '$4')})
         SELECT NULL AS id, 'Bez řešitele' AS name, NULL AS role, true AS active, ${agg}, ${nowCols}
           FROM (SELECT 1) one LEFT JOIN leads l ON l.owner_id IS NULL AND l.tenant_id=$1 AND l.received_at >= $2 AND l.received_at < $3
           LEFT JOIN n ON n.owner_id IS NULL
          GROUP BY n.waiting_now, n.in_progress_now, n.overdue_now, n.oldest_open_at`, [...args, now]);
      const byOwner = none && (none.total || none.waiting_now) ? [...people, none] : people;
      const byDept = await db.query(`SELECT coalesce(l.department,'Bez oddělení') AS name, ${agg} ${base} GROUP BY l.department ORDER BY total DESC`, args);
      const daily = await db.query(`SELECT to_char(l.received_at AT TIME ZONE $4, 'YYYY-MM-DD') AS day, count(*)::int AS n,
          count(*) FILTER (WHERE l.first_response_at IS NOT NULL)::int AS responded ${base} GROUP BY 1 ORDER BY 1`, [...args, tz]);
      const bySource = await db.query(`SELECT l.source AS name, count(*)::int AS n ${base} GROUP BY l.source`, args);
      return { days: p.from ? Math.round((+until - +since) / 86400_000) : p.days, since, until, total, current, byOwner, byDept, daily, bySource };
    }],
    ['GET', /^\/api\/settings$/, async (r) => {
      const a = await actor(r.headers);
      if (a.role === 'agent') throw new Forbidden('jen vedoucí');
      const t = a.tenant_id;
      const [tenant] = await db.query(`SELECT name, tz, retention_days FROM tenants WHERE id=$1`, [t]);
      return {
        tenant,
        policies: await db.query(`SELECT id, name, open_min, close_min, workdays, always, steps FROM sla_policies WHERE tenant_id=$1 AND active ORDER BY id`, [t]),
        rules: await db.query(`SELECT r.id, r.priority, r.name, r.contains, r.department, r.policy_id,
            (SELECT coalesce(array_agg(u.name ORDER BY u.name), '{}') FROM users u WHERE u.id = ANY(r.assignee_ids) AND u.active) AS assignees
          FROM routing_rules r WHERE r.tenant_id=$1 ORDER BY r.priority`, [t]),
        mailboxes: await db.query(`SELECT id, provider, address, purpose, last_sync_ok_at, last_error, fail_count, silence_hours FROM mailboxes WHERE tenant_id=$1 AND active ORDER BY purpose, address`, [t]),
        sources: await db.query(`SELECT id, name, (hmac_secret IS NOT NULL) AS signed FROM intake_sources WHERE tenant_id=$1 ORDER BY name`, [t]),
        webhooks: await db.query(`SELECT e.id, e.url, e.events,
            (SELECT count(*)::int FROM webhook_deliveries d WHERE d.endpoint_id=e.id AND d.status='failed') AS failed,
            (SELECT count(*)::int FROM webhook_deliveries d WHERE d.endpoint_id=e.id AND d.status='pending') AS pending
          FROM webhook_endpoints e WHERE e.tenant_id=$1`, [t]),
        users: await db.query(`SELECT id, name, email, role, active FROM users WHERE tenant_id=$1 ORDER BY active DESC, role DESC, name`, [t]),
      };
    }],
  ] as typeof routes));
  if (dev) routes.push(['POST', /^\/dev\/([^/]+)$/, (r, m) => dev.simulate(m[1], r.body ?? {})]);

  return {
    async request(r: ApiReq): Promise<ApiRes> {
      for (const [method, re, fn] of routes) {
        const m = r.path.match(re);
        if (r.method !== method || !m) continue;
        try {
          const out = await fn(r, m);
          return Array.isArray(out) && typeof out[0] === 'number' && out.length === 2 && !Array.isArray(out[1]) && typeof out[1] === 'object'
            ? { status: out[0], json: out[1] } : { status: 200, json: out };
        } catch (e: any) {
          if (e instanceof Forbidden) return { status: 403, json: { error: e.message } };
          if (e instanceof NotFound) return { status: 404, json: { error: e.message } };
          if (e instanceof BadRequest) return { status: 400, json: { error: e.message } };
          if (e instanceof z.ZodError) return { status: 400, json: { error: e.flatten() } };
          console.error(e);
          return { status: 500, json: { error: 'internal' } };
        }
      }
      return { status: 404, json: { error: 'not found' } };
    },
  };
}
