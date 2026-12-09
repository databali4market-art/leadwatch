import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { createApi, sha256hex, type ApiOpts } from './api.js';

export const hashToken = sha256hex;

export function buildApp(opts: ApiOpts) {
  const api = createApi(opts);
  const app = Fastify();
  app.all('/:p1/*', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!/^\/(api|ingest|dev)\//.test(path)) return reply.callNotFound();
    const res = await api.request({ method: req.method, path, query: req.query as any, headers: req.headers as any, body: req.body });
    return reply.code(res.status).send(res.json);
  });
  app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) });
  return app;
}
