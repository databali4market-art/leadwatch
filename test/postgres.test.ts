import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PostgresDb } from '../src/db.postgres.js';
import { MIGRATIONS } from '../src/db.js';
const MIGRATION_COUNT = MIGRATIONS.length;
import { seedDemo } from '../src/seed.js';
import { FixedClock } from '../src/clock.js';
import { FakeProvider } from '../src/providers/fake.js';
import { MemoryNotifier } from '../src/domain/notifier.js';
import { tick } from '../src/worker.js';
import { T0 } from './helpers.js';

/** Stejný kód přes síťový protokol PostgreSQL (ovladač `pg`): ověřuje PostgresDb, migrace i transakce. */
describe('PostgresDb (ovladač pg přes PGlite socket)', () => {
  it('migrace, tok poptávky, eskalace a odpověď fungují i přes pg', async () => {
    const pglite = new PGlite();
    const server = new PGLiteSocketServer({ db: pglite, port: 54329, maxConnections: 4 });
    await server.start();
    const db = await PostgresDb.connect('postgresql://postgres:postgres@127.0.0.1:54329/postgres', { max: 2 });
    try {
      await seedDemo(db);
      const clock = new FixedClock(T0), provider = new FakeProvider(), notifier = new MemoryNotifier();
      provider.push('poptavky@novak-auto.example', { id: 'm1', folder: 'inbox', from: 'web@x.cz', to: [], subject: 'nové vozy', receivedAt: clock.now(), body: 'Jméno: Jan\nE-mail: jan@example.com' });
      const run = () => tick(db, { provider, notifier, now: clock.now() });
      await run();
      expect((await db.query(`SELECT owner_id, status FROM leads`))[0]).toEqual({ owner_id: 'adam', status: 'new' });
      clock.advance(31); await run();
      expect(notifier.sent.map((n) => n.to.split('@')[0])).toEqual(['adam', 'adam']);
      provider.push('adam@novak-auto.example', { id: 's1', folder: 'sent', from: 'adam@novak-auto.example', to: ['jan@example.com'], subject: 'Re', body: '', receivedAt: clock.now() });
      await run();
      expect((await db.query(`SELECT status FROM leads`))[0].status).toBe('answered');
      expect((await db.query(`SELECT count(*)::int AS n FROM schema_migrations`))[0].n).toBe(MIGRATION_COUNT);
      // druhé připojení (restart instance) migrace nezopakuje
      const db2 = await PostgresDb.connect('postgresql://postgres:postgres@127.0.0.1:54329/postgres', { max: 1 });
      expect((await db2.query(`SELECT count(*)::int AS n FROM schema_migrations`))[0].n).toBe(MIGRATION_COUNT);
      await db2.close();
    } finally {
      await db.close();
      await server.stop();
      await pglite.close();
    }
  }, 60_000);
});
