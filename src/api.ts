/** API nezávislé na HTTP serveru: běží pod Fastify (Node) i přímo v prohlížeči (GitHub Pages demo). */
import { z } from 'zod';
import type { Db } from './db.js';
import type { Clock } from './clock.js';
import { createLead, claim, respond, assign, close, Forbidden, NotFound, type Actor } from './domain/leads.js';

export async function sha256hex(t: string): Promise<string> {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const Webhook = z.object({
  submissionId: z.string().min(1),
  name: z.string().optional(), email: z.string().email().optional(), phone: z.string().optional(),
  subject: z.string().optional(), message: z.string().optional(),
  fields: z.record(z.string(), z.string()).optional(), submittedAt: z.string().datetime().optional(),
});

export interface ApiOpts { db: Db; clock: Clock; devAuth?: boolean; mode?: 'dev' | 'session'; dev?: { simulate: (kind: string, body: any) => Promise<any> } }
export interface ApiReq { method: string; path: string; query?: Record<string, string>; headers: Record<string, string | undefined>; body?: any }
export interface ApiRes { status: number; json: unknown }

export function createApi({ db, clock, devAuth, dev, mode = 'dev' }: ApiOpts) {
  async function actor(h: ApiReq['headers']): Promise<Actor> {
    if (!devAuth) throw new Forbidden('přihlášení není implementováno');
    const [u] = await db.query(`SELECT id, tenant_id, role FROM users WHERE id=$1`, [h['x-user-id'] ?? null]);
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
      const p = Webhook.safeParse(r.body);
      if (!p.success) return [400, { ok: false, error: p.error.flatten() }];
      const b = p.data, now = clock.now();
      const result = await db.tx((q) => createLead(q, now, {
        tenantId: src.tenant_id, source: 'webhook', dedupeKey: `wh:${src.id}:${b.submissionId}`,
        receivedAt: b.submittedAt ? new Date(b.submittedAt) : now, name: b.name, email: b.email?.toLowerCase(),
        phone: b.phone, subject: b.subject, message: b.message, fields: b.fields,
        parseStatus: b.email || b.phone ? (b.name ? 'ok' : 'partial') : 'failed',
      }));
      return { ok: true, result };
    }],
    ['GET', /^\/api\/me$/, async (r) => {
      const a = await actor(r.headers);
      return { me: a, mode, users: await db.query(`SELECT id, name, role FROM users WHERE tenant_id=$1 ORDER BY role DESC, name`, [a.tenant_id]) };
    }],
    ['GET', /^\/api\/leads$/, async (r) => {
      const a = await actor(r.headers);
      const { status } = z.object({ status: z.string().optional() }).parse(r.query ?? {});
      return db.query(
        `SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id=l.owner_id
          WHERE l.tenant_id=$1 AND ($2::text IS NULL OR l.status=$2) ORDER BY l.received_at DESC LIMIT 200`, [a.tenant_id, status ?? null]);
    }],
    ['GET', /^\/api\/leads\/([^/]+)\/events$/, async (r, m) => {
      const a = await actor(r.headers);
      return db.query(`SELECT at, actor, type, data FROM lead_events WHERE lead_id=$1 AND tenant_id=$2 ORDER BY at, id`, [m[1], a.tenant_id]);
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
      const boxes = await db.query(`SELECT address, purpose, last_sync_ok_at, last_error FROM mailboxes WHERE tenant_id=$1 ORDER BY address`, [a.tenant_id]);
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
      return { byStatus, responded: m.answered, medianResponseMin: m.median_min, escalations: e.n, now: clock.now() };
    }],
  ];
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
          if (e instanceof z.ZodError) return { status: 400, json: { error: e.flatten() } };
          console.error(e);
          return { status: 500, json: { error: 'internal' } };
        }
      }
      return { status: 404, json: { error: 'not found' } };
    },
  };
}
