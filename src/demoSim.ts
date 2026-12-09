import type { Db } from './db.js';
import type { Clock } from './clock.js';
import type { FakeProvider } from './providers/fake.js';
import type { MemoryNotifier } from './domain/notifier.js';
import { tick } from './worker.js';

/** Simulace pro demo: vloží e-mail do simulované pošty, posune čas, vyvolá výpadek; vždy pak pustí průchod workeru. */
export function makeSim(db: Db, clock: Clock, provider: FakeProvider, notifier: MemoryNotifier) {
  let n = 0;
  const run = () => tick(db, { provider, notifier, now: clock.now() });
  return {
    run,
    async simulate(kind: string, b: any) {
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
      } else if (kind === 'advance') clock.advance(Number(b.minutes ?? 30));
      else if (kind === 'outage') provider.failing = !!b.on;
      const r = await run();
      return { ok: true, ...r, outbox: notifier.sent.slice(-10) };
    },
  };
}
