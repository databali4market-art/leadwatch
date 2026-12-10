import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { createApi, sha256hex, type ApiOpts } from './api.js';
import { cookie, finishLogin, parseCookies, sign, startLogin, verify, type AuthConfig } from './auth.js';

export const hashToken = sha256hex;
const SESSION = 'lw_session', FLOW = 'lw_flow', DAY = 86400;

/** Jednoduchý okénkový limiter v paměti (jedna instance); klíč = např. IP + cesta. */
export function rateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string, now = Date.now()) => {
    const h = hits.get(key);
    if (!h || h.reset <= now) { hits.set(key, { n: 1, reset: now + windowMs }); if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); return true; }
    return ++h.n <= max;
  };
}

/** Požadavek z naší stránky? (Origin, případně Sec-Fetch-Site). Požadavky bez obou hlaviček (curl, testy) se pouští. */
function sameOrigin(h: Record<string, any>, baseUrl: string): boolean {
  if (h['sec-fetch-site'] && !['same-origin', 'none'].includes(h['sec-fetch-site'])) return false;
  if (h.origin) { try { return new URL(h.origin).origin === new URL(baseUrl).origin; } catch { return false; } }
  return true;
}

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/**
 * Bez `auth` běží vývojový režim (hlavička x-user-id). S `auth` se uživatel určuje jen
 * z podepsané session cookie a hlavička x-user-id se ignoruje.
 */
export function buildApp(opts: Omit<ApiOpts, 'mode'> & { auth?: AuthConfig; trustProxy?: boolean; limits?: { webhookPerMin?: number; authPerMin?: number } }) {
  const { auth } = opts;
  const api = createApi({ ...opts, devAuth: true, mode: auth ? 'session' : 'dev' });
  const secure = !!auth?.baseUrl.startsWith('https://');
  const app = Fastify({ bodyLimit: 256 * 1024, trustProxy: opts.trustProxy ?? false });
  const webhookLimit = rateLimiter(opts.limits?.webhookPerMin ?? 120, 60_000);
  const authLimit = rateLimiter(opts.limits?.authPerMin ?? 30, 60_000);

  // bezpečnostní hlavičky pro všechny odpovědi
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'same-origin').header('x-frame-options', 'DENY').header('content-security-policy', CSP);
    if (secure) reply.header('strict-transport-security', 'max-age=15552000');
    if (req.url.startsWith('/api/') || req.url.startsWith('/auth/')) reply.header('cache-control', 'no-store');
  });
  // JSON se zpracuje sám, aby zůstalo původní tělo pro ověření podpisu webhooku (HMAC)
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    if (!body) return done(null, {});
    try { done(null, JSON.parse(body as string)); } catch { const e: any = new Error('neplatný JSON'); e.statusCode = 400; done(e); }
  });
  app.get('/healthz', async (_req, reply) => { const r = await api.request({ method: 'GET', path: '/healthz', headers: {} }); return reply.code(r.status).send(r.json); });

  app.all('/:p1/*', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!/^\/(api|ingest|dev)\//.test(path)) return reply.callNotFound();
    if (path.startsWith('/ingest/') && !webhookLimit(`${req.ip}:${path}`)) return reply.code(429).send({ ok: false, error: 'příliš mnoho požadavků' });
    const headers: Record<string, string | undefined> = { ...(req.headers as any) };
    if (auth && path.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req.headers, auth.baseUrl))
      return reply.code(403).send({ error: 'požadavek z cizího webu' }); // CSRF: kromě SameSite cookie i kontrola původu
    if (auth) {
      const s = verify<{ u: string }>(auth.secret, parseCookies(req.headers.cookie)[SESSION]);
      headers['x-user-id'] = s?.u; // vždy přepíšeme: klient si identitu určit nemůže
    }
    const res = await api.request({ method: req.method, path, query: req.query as any, headers, body: req.body, rawBody: (req as any).rawBody });
    return reply.code(res.status).send(res.json);
  });

  if (auth) {
    app.addHook('onRequest', async (req, reply) => { if (req.url.startsWith('/auth/') && !authLimit(req.ip)) return reply.code(429).send({ error: 'příliš mnoho pokusů' }); });
    app.get('/auth/providers', async () => auth.providers.map((p) => ({ id: p.id, label: p.label })));
    app.get('/auth/callback', async (req, reply) => {
      try {
        const email = await finishLogin(auth, parseCookies(req.headers.cookie)[FLOW], req.query as any);
        const [u] = await opts.db.query(`SELECT id FROM users WHERE lower(email)=$1 AND active`, [email]);
        if (!u) return reply.code(403).type('text/html; charset=utf-8').send(`<p>Účet ${email.replace(/[<>&]/g, '')} nemá v LeadWatch přístup. Požádejte správce o přidání.</p><p><a href="/">Zpět</a></p>`);
        reply.header('set-cookie', [cookie(SESSION, sign(auth.secret, { u: u.id, exp: Math.floor(Date.now() / 1000) + 7 * DAY }), { maxAge: 7 * DAY, secure }), cookie(FLOW, '', { maxAge: 0, secure })]);
        return reply.redirect('/');
      } catch (e: any) {
        return reply.code(400).type('text/html; charset=utf-8').send(`<p>Přihlášení selhalo: ${String(e.message).replace(/[<>&]/g, '')}</p><p><a href="/">Zkusit znovu</a></p>`);
      }
    });
    app.get('/auth/:provider', async (req, reply) => {
      const l = startLogin(auth, (req.params as any).provider);
      if (!l) return reply.code(404).send({ error: 'neznámý poskytovatel' });
      reply.header('set-cookie', cookie(FLOW, l.cookie, { maxAge: 600, secure }));
      return reply.redirect(l.url);
    });
    app.post('/auth/logout', async (req, reply) => {
      if (!sameOrigin(req.headers, auth.baseUrl)) return reply.code(403).send({ error: 'požadavek z cizího webu' });
      reply.header('set-cookie', cookie(SESSION, '', { maxAge: 0, secure }));
      return { ok: true };
    });
  }
  app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) });
  return app;
}
