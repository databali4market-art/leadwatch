import type { Db } from './db.js';
import type { MailProvider } from './providers/types.js';
import { syncMailbox } from './domain/ingest.js';
import { runEscalations, checkHealth, checkSilence, runRetention } from './domain/escalation.js';
import { deliver, type Notifier } from './domain/notifier.js';
import { deliverWebhooks } from './domain/outbound.js';

/**
 * Jeden průchod workeru: synchronizace schránek → eskalace → kontrola zdraví a ticha → doručení upozornění a webhooků → heartbeat.
 * Bezpečné pouštět z více workerů současně (nájem schránek, SKIP LOCKED u eskalací).
 */
export async function tick(db: Db, deps: { provider: MailProvider; notifier: Notifier; now: Date; baseUrl?: string; fetch?: typeof fetch }) {
  const boxes = await db.query(`SELECT id FROM mailboxes WHERE active ORDER BY id`);
  for (const { id } of boxes) {
    const [mb] = await db.query(`SELECT * FROM mailboxes WHERE id=$1`, [id]);
    await syncMailbox(db, deps.provider, deps.now, mb); // chyby jedné schránky se zapíší k ní a nezastaví ostatní
  }
  const escalated = await runEscalations(db, deps.now);
  await checkHealth(db, deps.now);
  await checkSilence(db, deps.now);
  await deliver(db, deps.notifier, deps.now, deps.baseUrl);
  await deliverWebhooks(db, deps.now, deps.fetch);
  await runRetention(db, deps.now);
  await db.query(`INSERT INTO worker_state (id, last_tick_at) VALUES ('main',$1) ON CONFLICT (id) DO UPDATE SET last_tick_at=$1`, [deps.now]);
  return { escalated };
}
