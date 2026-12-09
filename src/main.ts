/** Ostrý provoz: konfigurace ze souboru, skutečné poskytovatele pošty, odesílání upozornění, přihlášení přes OIDC. */
import { readFileSync } from 'node:fs';
import { Db } from './db.js';
import { Clock } from './clock.js';
import { loadConfig } from './config.js';
import { buildApp } from './server.js';
import { tick } from './worker.js';
import { providersFromEnv } from './auth.js';
import { GraphAuth, GraphProvider } from './providers/graph.js';
import { GmailProvider, GoogleTokens } from './providers/gmail.js';
import { MultiProvider } from './providers/multi.js';
import { ConsoleNotifier, GraphNotifier, SmtpNotifier } from './domain/notifiers.js';
import type { MailProvider } from './providers/types.js';

const env = process.env;
const need = (k: string) => env[k] ?? (() => { throw new Error(`Chybí proměnná prostředí ${k}`); })();

// DATABASE_URL = skutečný PostgreSQL (doporučeno pro ostrý provoz, víc workerů); jinak PGlite na disku (jedna instance)
const db = env.DATABASE_URL ? await (await import('./db.postgres.js')).PostgresDb.connect(env.DATABASE_URL) : await Db.open(env.DATA_DIR ?? './.pgdata');
await loadConfig(db, JSON.parse(readFileSync(env.CONFIG_FILE ?? './config.json', 'utf8')));

const by: Record<string, MailProvider> = {};
let graphAuth: GraphAuth | undefined;
if (env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET) {
  graphAuth = new GraphAuth({ tenantId: env.MS_TENANT_ID, clientId: env.MS_CLIENT_ID, clientSecret: env.MS_CLIENT_SECRET });
  by.graph = new GraphProvider(graphAuth);
}
if (env.GOOGLE_CLIENT_ID || env.GOOGLE_SA_EMAIL) {
  by.gmail = new GmailProvider(new GoogleTokens({
    clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    refreshTokens: env.GMAIL_REFRESH_TOKENS ? Object.fromEntries(Object.entries(JSON.parse(env.GMAIL_REFRESH_TOKENS)).map(([k, v]) => [k.toLowerCase(), v as string])) : undefined,
    serviceAccount: env.GOOGLE_SA_EMAIL ? { email: env.GOOGLE_SA_EMAIL, privateKey: need('GOOGLE_SA_KEY') } : undefined,
  }));
}

const notifier =
  env.NOTIFY_MODE === 'graph' ? new GraphNotifier(graphAuth ?? (() => { throw new Error('NOTIFY_MODE=graph vyžaduje MS_* proměnné'); })(), need('NOTIFY_FROM'))
  : env.NOTIFY_MODE === 'smtp' ? new SmtpNotifier(need('SMTP_URL'), need('NOTIFY_FROM'))
  : new ConsoleNotifier();

const baseUrl = (env.BASE_URL ?? `http://localhost:${env.PORT ?? 3000}`).replace(/\/$/, '');
const providers = providersFromEnv(env);
if (!providers.length) console.warn('Není nakonfigurované přihlášení (GOOGLE_* nebo MS_CLIENT_*). Nikdo se nepřihlásí.');
const app = buildApp({ db, clock: new Clock(), auth: { secret: need('SESSION_SECRET'), baseUrl, providers }, trustProxy: env.TRUST_PROXY === 'true' });

const provider = new MultiProvider(by);
const clock = new Clock();
let running = false;
async function loop() {
  if (running) return;
  running = true;
  try { await tick(db, { provider, notifier, now: clock.now(), baseUrl }); }
  catch (e) { console.error('tick selhal:', e); }
  finally { running = false; }
}
setInterval(loop, Number(env.TICK_SECONDS ?? 30) * 1000);
void loop();

await app.listen({ port: Number(env.PORT ?? 3000), host: '0.0.0.0' });
console.log(`LeadWatch běží na ${baseUrl} · poskytovatelé pošty: ${Object.keys(by).join(', ') || 'žádný'} · upozornění: ${env.NOTIFY_MODE ?? 'log'}`);
