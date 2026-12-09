/** Demo v prohlížeči: celý backend (PGlite + doména + API) běží na stránce, žádný server. Data jsou jen v paměti dané karty. */
import { Db } from './db.js';
import { Clock } from './clock.js';
import { FakeProvider } from './providers/fake.js';
import { MemoryNotifier } from './domain/notifier.js';
import { createApi } from './api.js';
import { seedDemo } from './seed.js';
import { makeSim } from './demoSim.js';

(window as any).__demo = true;
(window as any).__ready = (async () => {
  const db = await Db.open();
  await seedDemo(db, { always: true });
  const clock = new Clock();
  const sim = makeSim(db, clock, new FakeProvider(), new MemoryNotifier());
  const api = createApi({ db, clock, devAuth: true, dev: sim });
  setInterval(() => sim.run().catch(console.error), 30_000);
  await sim.run();
  // požadavky z UI na /api, /dev a /ingest obslouží místní API místo sítě
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: any, init: any = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const rel = url.pathname.slice(new URL('./', location.href).pathname.length - 1);
    if (!/^\/(api|ingest|dev)\//.test(rel)) return realFetch(input, init);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const res = await api.request({ method: init.method ?? 'GET', path: rel, query: Object.fromEntries(url.searchParams), headers, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(res.json), { status: res.status, headers: { 'content-type': 'application/json' } });
  };
})();
