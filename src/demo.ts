import { Db } from './db.js';
import { Clock } from './clock.js';
import { FakeProvider } from './providers/fake.js';
import { MemoryNotifier } from './domain/notifier.js';
import { buildApp } from './server.js';
import { seedDemo } from './seed.js';
import { tick } from './worker.js';

const db = await Db.open();
await seedDemo(db, { always: true }); // v demu 24/7, ať jde lhůty posouvat tlačítkem
const clock = new Clock();
const provider = new FakeProvider();
const notifier = new MemoryNotifier();
let n = 0;

const app = buildApp({
  db, clock, devAuth: true,
  dev: {
    async simulate(kind, b) {
      const now = clock.now();
      if (kind === 'form') {
        provider.push('poptavky@novak-auto.example', {
          id: `m${++n}`, folder: 'inbox', from: 'web@novak-auto.example', to: ['poptavky@novak-auto.example'],
          subject: b.subject ?? 'Poptávka z webu: nové vozy', receivedAt: now,
          body: `Jméno: ${b.name ?? 'Jan Novák'}\nE-mail: ${b.email ?? 'jan.novak@example.com'}\nTelefon: ${b.phone ?? '+420 777 123 456'}\nZpráva: ${b.message ?? 'Zajímá mě nový model, jaká je dostupnost?'}`,
        });
      } else if (kind === 'reply') {
        provider.push(`${b.agent ?? 'adam'}@novak-auto.example`, {
          id: `s${++n}`, folder: 'sent', from: `${b.agent ?? 'adam'}@novak-auto.example`, to: [b.to ?? 'jan.novak@example.com'],
          subject: 'Re: Poptávka', body: '(neukládá se)', receivedAt: now,
        });
      } else if (kind === 'advance') {
        clock.advance(Number(b.minutes ?? 30));
      } else if (kind === 'outage') {
        provider.failing = !!b.on;
      }
      const r = await tick(db, { provider, notifier, now: clock.now() });
      return { ok: true, ...r, outbox: notifier.sent.slice(-10) };
    },
  },
});
const loop = setInterval(() => tick(db, { provider, notifier, now: clock.now() }).catch(console.error), 30_000);
loop.unref();
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '0.0.0.0' });
console.log(`LeadWatch demo: http://localhost:${port}  (webhook token: demo-token)`);
