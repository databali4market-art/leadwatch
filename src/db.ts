import { PGlite } from '@electric-sql/pglite';

export interface Q {
  query<T = any>(sql: string, params?: any[]): Promise<T[]>;
}

export const SCHEMA = `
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

export class Db implements Q {
  private constructor(readonly pg: PGlite) {}

  static async open(dataDir?: string): Promise<Db> {
    const pg = new PGlite(dataDir);
    await pg.exec(SCHEMA);
    return new Db(pg);
  }

  async query<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    return (await this.pg.query<T>(sql, params)).rows;
  }

  /** Transakce: při výjimce se vše vrátí zpět. */
  async tx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    return this.pg.transaction((t) =>
      fn({ query: async (sql: string, params: any[] = []) => (await t.query(sql, params)).rows as any }),
    );
  }
}
