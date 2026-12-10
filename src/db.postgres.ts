/** Skutečný PostgreSQL (více workerů, spravovaná databáze). Jen pro Node, v prohlížeči se nepoužívá. */
import pg from 'pg';
import { Db, migrate, type Q } from './db.js';

pg.types.setTypeParser(20, (v) => Number(v)); // bigint → number (count(*) apod.)

export class PostgresDb extends Db {
  private constructor(private pool: pg.Pool) { super(); }

  static async connect(url: string, opts: { max?: number } = {}): Promise<PostgresDb> {
    const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 10 });
    // chyba nečinného spojení (restart databáze) nesmí shodit proces; pool si vytvoří nové
    pool.on('error', (e) => console.error('PostgreSQL: chyba nečinného spojení:', e.message));
    const db = new PostgresDb(pool);
    // migrace pod advisory zámkem, aby se při současném startu více instancí nepraly
    const c = await pool.connect();
    try {
      await c.query('SELECT pg_advisory_lock(727274)');
      await migrate((x) => c.query(x), async (x, p = []) => (await c.query(x, p)).rows);
    } finally {
      await c.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
      c.release();
    }
    return db;
  }

  async query<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    return (await this.pool.query(sql, params)).rows as T[];
  }

  async tx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn({ query: async (sql: string, params: any[] = []) => (await c.query(sql, params)).rows as any });
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async close() { await this.pool.end(); }
}
