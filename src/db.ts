import { PGlite } from '@electric-sql/pglite';

export interface Q {
  query<T = any>(sql: string, params?: any[]): Promise<T[]>;
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS tenants (
  id text PRIMARY KEY, name text NOT NULL, tz text NOT NULL DEFAULT 'Europe/Prague');
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id),
  name text NOT NULL, email text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','manager','agent')),
  manager_id text REFERENCES users(id));
CREATE TABLE IF NOT EXISTS mailboxes (
  id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id),
  provider text NOT NULL, address text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('intake','agent')),
  user_id text REFERENCES users(id),
  cursor text, last_sync_ok_at timestamptz, last_alarm_at timestamptz, last_error text);
CREATE TABLE IF NOT EXISTS raw_messages (
  mailbox_id text NOT NULL REFERENCES mailboxes(id), message_id text NOT NULL,
  tenant_id text NOT NULL, folder text NOT NULL, from_addr text, subject text,
  body text, received_at timestamptz NOT NULL, stored_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, message_id));
CREATE TABLE IF NOT EXISTS sla_policies (
  id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id), name text NOT NULL,
  open_min int NOT NULL DEFAULT 480, close_min int NOT NULL DEFAULT 1020,
  workdays int[] NOT NULL DEFAULT '{1,2,3,4,5}', always boolean NOT NULL DEFAULT false,
  steps jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS routing_rules (
  id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id),
  priority int NOT NULL, name text NOT NULL, contains text[] NOT NULL DEFAULT '{}',
  department text, assignee_ids text[] NOT NULL DEFAULT '{}', policy_id text REFERENCES sla_policies(id));
CREATE TABLE IF NOT EXISTS leads (
  id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id),
  status text NOT NULL CHECK (status IN ('new','unassigned','claimed','answered','won','lost','spam')),
  contact_name text, contact_email text, contact_phone text,
  subject text, message text, fields jsonb NOT NULL DEFAULT '{}',
  department text, owner_id text REFERENCES users(id), policy_id text REFERENCES sla_policies(id),
  parse_status text NOT NULL DEFAULT 'ok', source text NOT NULL, dedupe_key text NOT NULL,
  received_at timestamptz NOT NULL, sla_started_at timestamptz NOT NULL,
  first_response_at timestamptz, responded_by text,
  escalation_step int NOT NULL DEFAULT 0, next_escalation_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedupe_key));
CREATE INDEX IF NOT EXISTS leads_due ON leads (next_escalation_at) WHERE next_escalation_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS lead_events (
  id text PRIMARY KEY, lead_id text NOT NULL REFERENCES leads(id), tenant_id text NOT NULL,
  at timestamptz NOT NULL, actor text NOT NULL, type text NOT NULL, data jsonb NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS escalations (
  lead_id text NOT NULL REFERENCES leads(id), step int NOT NULL, at timestamptz NOT NULL,
  PRIMARY KEY (lead_id, step));
CREATE TABLE IF NOT EXISTS notifications (
  id text PRIMARY KEY, tenant_id text NOT NULL, user_id text NOT NULL, lead_id text,
  kind text NOT NULL, subject text NOT NULL, body text NOT NULL,
  status text NOT NULL DEFAULT 'pending', attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL, last_error text, created_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS intake_sources (
  id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id),
  name text NOT NULL, token_hash text NOT NULL UNIQUE);
`;


/** Migrace se aplikují postupně a jen jednou (tabulka schema_migrations). Nové změny schématu přidávat na konec. */
export const MIGRATIONS: { id: number; sql: string }[] = [
  { id: 1, sql: SCHEMA_V1 },
  { id: 2, sql: `
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS lease_until timestamptz;
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS next_sync_at timestamptz;
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS fail_count int NOT NULL DEFAULT 0;
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS silence_hours int;
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS last_silence_alarm_at timestamptz;
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS retention_days int;
    ALTER TABLE intake_sources ADD COLUMN IF NOT EXISTS hmac_secret text;
    CREATE TABLE IF NOT EXISTS worker_state (id text PRIMARY KEY, last_tick_at timestamptz, last_retention_at timestamptz);
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id), url text NOT NULL, secret text,
      events text[] NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id text PRIMARY KEY, tenant_id text NOT NULL, endpoint_id text NOT NULL, event text NOT NULL, lead_id text,
      payload jsonb NOT NULL, status text NOT NULL DEFAULT 'pending', attempts int NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL, last_error text, created_at timestamptz NOT NULL);
    CREATE INDEX IF NOT EXISTS wd_due ON webhook_deliveries (next_attempt_at) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS tenant_audit (
      id text PRIMARY KEY, tenant_id text NOT NULL, at timestamptz NOT NULL, actor text NOT NULL, type text NOT NULL, data jsonb NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS leads_tenant_received ON leads (tenant_id, received_at DESC);
    CREATE INDEX IF NOT EXISTS events_lead ON lead_events (lead_id, at);
  ` },
  { id: 3, sql: `
    -- položky odebrané z konfigurace se deaktivují (historie zůstává), nemažou
    ALTER TABLE users ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
    ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
    ALTER TABLE sla_policies ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
    CREATE INDEX IF NOT EXISTS notif_due ON notifications (next_attempt_at) WHERE status='pending';
    CREATE INDEX IF NOT EXISTS leads_contact ON leads (tenant_id, lower(contact_email));
    CREATE INDEX IF NOT EXISTS leads_owner_open ON leads (tenant_id, owner_id) WHERE status IN ('new','unassigned','claimed');
  ` },
];

export async function migrate(exec: (sql: string) => Promise<unknown>, query: (sql: string, p?: any[]) => Promise<any[]>) {
  await exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await query(`SELECT id FROM schema_migrations`)).map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await exec(m.sql);
    await query(`INSERT INTO schema_migrations (id) VALUES ($1)`, [m.id]);
  }
}

export abstract class Db implements Q {
  abstract query<T = any>(sql: string, params?: any[]): Promise<T[]>;
  /** Transakce: při výjimce se vše vrátí zpět. */
  abstract tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  /** Uzavře spojení (při ukončení procesu). */
  abstract close(): Promise<void>;

  /** PGlite (PostgreSQL v procesu): bez dataDir v paměti, s dataDir na disku. Jedna instance aplikace. */
  static async open(dataDir?: string): Promise<Db> {
    const pg = new PGlite(dataDir);
    await migrate((x) => pg.exec(x), async (x, p = []) => (await pg.query(x, p)).rows);
    return new PgliteDb(pg);
  }
}

class PgliteDb extends Db {
  constructor(readonly pg: PGlite) { super(); }
  async query<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    return (await this.pg.query<T>(sql, params)).rows;
  }
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    return this.pg.transaction((t) =>
      fn({ query: async (sql: string, params: any[] = []) => (await t.query(sql, params)).rows as any }));
  }
  close() { return this.pg.close(); }
}
