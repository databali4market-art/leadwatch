import type { Db } from './db.js';
import type { MailProvider } from './providers/types.js';
import { syncMailbox } from './domain/ingest.js';
import { runEscalations, checkHealth } from './domain/escalation.js';
import { deliver, type Notifier } from './domain/notifier.js';

/** Jeden průchod workeru: synchronizace schránek → eskalace → kontrola zdraví → doručení notifikací. */
export async function tick(db: Db, deps: { provider: MailProvider; notifier: Notifier; now: Date }) {
  const boxes = await db.query(`SELECT * FROM mailboxes ORDER BY id`);
  for (const mb of boxes) await syncMailbox(db, deps.provider, deps.now, mb);
  const escalated = await runEscalations(db, deps.now);
  await checkHealth(db, deps.now);
  await deliver(db, deps.notifier, deps.now);
  return { escalated };
}
