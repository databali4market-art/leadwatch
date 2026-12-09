import type { Db } from './db.js';
import { sha256hex } from './crypto.js';

/** Demo klient: autosalon se dvěma odděleními, 30/120/480min eskalace. */
export async function seedDemo(db: Db, opts: { always?: boolean } = {}) {
  await db.query(`INSERT INTO tenants (id, name) VALUES ('t1','Autosalon Novák')`);
  const u = (id: string, name: string, role: string, mgr: string | null = null) =>
    db.query(`INSERT INTO users (id, tenant_id, name, email, role, manager_id) VALUES ($1,'t1',$2,$3,$4,$5)`,
      [id, name, `${id}@novak-auto.example`, role, mgr]);
  await u('olga', 'Olga Nováková', 'owner');
  await u('martin', 'Martin Vedoucí', 'manager');
  await u('adam', 'Adam Obchodník', 'agent', 'martin');
  await u('eva', 'Eva Servisní', 'agent', 'martin');
  await db.query(`INSERT INTO sla_policies (id, tenant_id, name, always, steps) VALUES ('sla1','t1','Výchozí',$1,$2::jsonb)`,
    [!!opts.always, JSON.stringify([{ afterMin: 30, target: 'owner' }, { afterMin: 120, target: 'manager' }, { afterMin: 480, target: 'account_owner' }])]);
  await db.query(`INSERT INTO routing_rules (id,tenant_id,priority,name,contains,department,assignee_ids,policy_id) VALUES
    ('r1','t1',1,'Nové vozy','{"nov","nový vůz","nové vozy"}','Nové vozy','{"adam"}','sla1'),
    ('r2','t1',2,'Servis','{"servis","oprava"}','Servis','{"eva"}','sla1')`);
  await db.query(`INSERT INTO mailboxes (id,tenant_id,provider,address,purpose) VALUES
    ('mb-intake','t1','fake','poptavky@novak-auto.example','intake'),
    ('mb-adam','t1','fake','adam@novak-auto.example','agent'),
    ('mb-eva','t1','fake','eva@novak-auto.example','agent')`);
  await db.query(`UPDATE mailboxes SET user_id='adam' WHERE id='mb-adam'`);
  await db.query(`UPDATE mailboxes SET user_id='eva' WHERE id='mb-eva'`);
  await db.query(`INSERT INTO intake_sources (id,tenant_id,name,token_hash) VALUES ('src1','t1','Web – formulář',$1)`, [await sha256hex('demo-token')]);
}
