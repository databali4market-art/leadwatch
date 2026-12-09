import { Db } from './db.js';
import { Clock } from './clock.js';
import { FakeProvider } from './providers/fake.js';
import { MemoryNotifier } from './domain/notifier.js';
import { buildApp } from './server.js';
import { seedDemo } from './seed.js';
import { makeSim } from './demoSim.js';

const db = await Db.open();
await seedDemo(db, { always: true }); // v demu 24/7, ať jde lhůty posouvat tlačítkem
const clock = new Clock();
const sim = makeSim(db, clock, new FakeProvider(), new MemoryNotifier());
const app = buildApp({ db, clock, devAuth: true, dev: sim });
void sim.run();
setInterval(() => sim.run().catch(console.error), 30_000).unref();
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '0.0.0.0' });
console.log(`LeadWatch demo: http://localhost:${port}  (webhook token: demo-token)`);
