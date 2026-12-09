import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { createApi, sha256hex, type ApiOpts } from './api.js';
import { cookie, finishLogin, parseCookies, sign, startLogin, verify, type AuthConfig } from './auth.js';

export const hashToken = sha256hex;
const SESSION = 'lw_session', FLOW = 'lw_flow', DAY = 86400;

/**
 * Bez `auth` běží vývojový režim (hlavička x-user-id). S `auth` se uživatel určuje jen
 * z podepsané session cookie a hlavička x-user-id se ignoruje.
 */
export function buildApp(opts: Omit<ApiOpts, 'mode'> & { auth?: AuthConfig }) {
  const { auth } = opts;
  const api = createApi({ ...opts, devAuth: true, mode: auth ? 'session' : 'dev' });
  const secure = !!auth?.baseUrl.startsWith('https://');
  const app = Fastify();

  app.all('/:p1/*', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!/^\/(api|ingest|dev)\//.test(path)) return reply.callNotFound();
    const headers: Record<string, string | undefined> = { ...(req.headers as any) };
    if (auth) {
      const s = verify<{ u: string }>(auth.secret, parseCookies(req.headers.cookie)[SESSION]);
      headers['x-user-id'] = s?.u; // vždy přepíšeme: klient si identitu určit nemůže
    }
    const res = await api.request({ method: req.method, path, query: req.query as any, headers, body: req.body });
    return reply.code(res.status).send(res.json);
  });

  if (auth) {
    app.get('/auth/providers', async () => auth.providers.map((p) => ({ id: p.id, label: p.label })));
    app.get('/auth/callback', async (req, reply) => {
      try {
        const email = await finishLogin(auth, parseCookies(req.headers.cookie)[FLOW], req.query as any);
        const [u] = await opts.db.query(`SELECT id FROM users WHERE lower(email)=$1`, [email]);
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
    app.post('/auth/logout', async (_req, reply) => {
      reply.header('set-cookie', cookie(SESSION, '', { maxAge: 0, secure }));
      return { ok: true };
    });
  }
  app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) });
  return app;
}
