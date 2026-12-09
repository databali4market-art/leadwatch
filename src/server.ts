import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';
import type { Clock } from './clock.js';
import { createLead, claim, respond, assign, close, Forbidden, NotFound, type Actor } from './domain/leads.js';

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

const Webhook = z.object({
  submissionId: z.string().min(1),
  name: z.string().optional(), email: z.string().email().optional(), phone: z.string().optional(),
  subject: z.string().optional(), message: z.string().optional(),
  fields: z.record(z.string(), z.string()).optional(), submittedAt: z.string().datetime().optional(),
});

export interface AppOpts { db: Db; clock: Clock; devAuth?: boolean; dev?: { simulate: (kind: string, body: any) => Promise<any> } }

export function buildApp({ db, clock, devAuth, dev }: AppOpts) {
  const app = Fastify();

  // Webhook formuláře: token zdroje (uložen jen jako hash)
  app.post('/ingest/:token', async (req, reply) => {
    const [src] = await db.query(`SELECT * FROM intake_sources WHERE token_hash=$1`, [hashToken((req.params as any).token)]);
    if (!src) return reply.code(404).send({ ok: false });
    const p = Webhook.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ ok: false, error: p.error.flatten() });
    const b = p.data;
    const now = clock.now();
    const result = await db.tx((q) => createLead(q, now, {
      tenantId: src.tenant_id, source: 'webhook', dedupeKey: `wh:${src.id}:${b.submissionId}`,
      receivedAt: b.submittedAt ? new Date(b.submittedAt) : now, name: b.name, email: b.email?.toLowerCase(),
      phone: b.phone, subject: b.subject, message: b.message, fields: b.fields,
      parseStatus: b.email || b.phone ? (b.name ? 'ok' : 'partial') : 'failed',
    }));
    return { ok: true, result };
  });

  // Přihlášení: jen vývojový režim (hlavička x-user-id). Produkčně Entra ID / Google OIDC (návrh).
  async function actor(req: any): Promise<Actor> {
    if (!devAuth) throw new Forbidden('přihlášení není implementováno');
    const [u] = await db.query(`SELECT id, tenant_id, role FROM users WHERE id=$1`, [req.headers['x-user-id']]);
    if (!u) throw new Forbidden('neznámý uživatel');
    return u;
  }
  app.setErrorHandler((e: any, _req, reply) => {
    if (e instanceof Forbidden) return reply.code(403).send({ error: e.message });
    if (e instanceof NotFound) return reply.code(404).send({ error: e.message });
    if (e instanceof z.ZodError) return reply.code(400).send({ error: e.flatten() });
    reply.code(500).send({ error: 'internal' });
    console.error(e);
  });

  app.get('/api/me', async (req) => {
    const a = await actor(req);
    const users = await db.query(`SELECT id, name, role FROM users WHERE tenant_id=$1 ORDER BY role DESC, name`, [a.tenant_id]);
    return { me: a, users };
  });

  app.get('/api/leads', async (req) => {
    const a = await actor(req);
    const { status } = z.object({ status: z.string().optional() }).parse(req.query);
    return db.query(
      `SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id=l.owner_id
        WHERE l.tenant_id=$1 AND ($2::text IS NULL OR l.status=$2) ORDER BY l.received_at DESC LIMIT 200`, [a.tenant_id, status ?? null]);
  });

  app.get('/api/leads/:id/events', async (req) => {
    const a = await actor(req);
    return db.query(`SELECT at, actor, type, data FROM lead_events WHERE lead_id=$1 AND tenant_id=$2 ORDER BY at, id`, [(req.params as any).id, a.tenant_id]);
  });

  // každá akce běží v transakci s `q`
  const tx = (f: (q: any, a: Actor, id: string, b: any, now: Date) => Promise<unknown>) =>
    async (req: any) => {
      const a = await actor(req);
      const now = clock.now();
      await db.tx((q) => f(q, a, req.params.id, req.body ?? {}, now));
      return { ok: true };
    };
  app.post('/api/leads/:id/claim', tx((q, a, id, _b, now) => claim(q, now, a, id)));
  app.post('/api/leads/:id/respond', tx((q, a, id, b, now) => {
    const p = z.object({ channel: z.enum(['phone', 'in_person', 'other']).default('phone'), note: z.string().optional() }).parse(b);
    return respond(q, now, a, id, p.channel, p.note);
  }));
  app.post('/api/leads/:id/assign', tx((q, a, id, b, now) => assign(q, now, a, id, z.object({ userId: z.string() }).parse(b).userId)));
  app.post('/api/leads/:id/close', tx((q, a, id, b, now) => close(q, now, a, id, z.object({ outcome: z.enum(['won', 'lost', 'spam']) }).parse(b).outcome)));

  app.get('/api/health', async (req) => {
    const a = await actor(req);
    const now = clock.now();
    const boxes = await db.query(`SELECT address, purpose, last_sync_ok_at, last_error FROM mailboxes WHERE tenant_id=$1 ORDER BY address`, [a.tenant_id]);
    return boxes.map((b) => ({ ...b, lagMinutes: b.last_sync_ok_at ? Math.round((+now - +b.last_sync_ok_at) / 60000) : null,
      ok: !!b.last_sync_ok_at && +now - +b.last_sync_ok_at < 15 * 60000 }));
  });

  app.get('/api/stats', async (req) => {
    const a = await actor(req);
    const byStatus = await db.query(`SELECT status, count(*)::int AS n FROM leads WHERE tenant_id=$1 GROUP BY status`, [a.tenant_id]);
    const [m] = await db.query(
      `SELECT count(*)::int AS answered,
              round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_response_at - received_at)/60))::numeric, 1)::float AS median_min
         FROM leads WHERE tenant_id=$1 AND first_response_at IS NOT NULL`, [a.tenant_id]);
    const [e] = await db.query(`SELECT count(*)::int AS n FROM escalations x JOIN leads l ON l.id=x.lead_id WHERE l.tenant_id=$1`, [a.tenant_id]);
    return { byStatus, responded: m.answered, medianResponseMin: m.median_min, escalations: e.n, now: clock.now() };
  });

  if (dev) {
    app.post('/dev/:kind', async (req) => dev.simulate((req.params as any).kind, req.body ?? {}));
  }
  app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) });
  return app;
}
