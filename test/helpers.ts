import { Db } from '../src/db.js';
import { FixedClock } from '../src/clock.js';
import { FakeProvider } from '../src/providers/fake.js';
import { MemoryNotifier } from '../src/domain/notifier.js';
import { seedDemo } from '../src/seed.js';
import { tick } from '../src/worker.js';

// úterý 9. 6. 2026, 9:00 pražského času (UTC+2)
export const T0 = new Date('2026-06-09T07:00:00Z');

export async function setup(opts: { always?: boolean } = {}) {
  const db = await Db.open();
  await seedDemo(db, opts);
  const clock = new FixedClock(T0);
  const provider = new FakeProvider();
  const notifier = new MemoryNotifier();
  let n = 0;
  const form = (o: { name?: string; email?: string; subject?: string; body?: string } = {}) =>
    provider.push('poptavky@novak-auto.example', {
      id: `m${++n}`, folder: 'inbox', from: 'web@novak-auto.example', to: ['poptavky@novak-auto.example'],
      subject: o.subject ?? 'Poptávka: nové vozy', receivedAt: clock.now(),
      body: o.body ?? `Jméno: ${o.name ?? 'Jan Novák'}\nE-mail: ${o.email ?? 'jan@example.com'}\nTelefon: +420 777 111 222\nZpráva: Dostupnost?`,
    });
  const sent = (agent: string, to: string, at = clock.now()) =>
    provider.push(`${agent}@novak-auto.example`, { id: `s${++n}`, folder: 'sent', from: `${agent}@novak-auto.example`, to: [to], subject: 'Re', body: 'x', receivedAt: at });
  const run = () => tick(db, { provider, notifier, now: clock.now() });
  const leads = () => db.query(`SELECT * FROM leads ORDER BY received_at, id`);
  return { db, clock, provider, notifier, form, sent, run, leads };
}
