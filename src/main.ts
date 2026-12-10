/** Ostrý provoz: konfigurace ze souboru, skutečné poskytovatele pošty, odesílání upozornění, přihlášení přes OIDC. */
import { readFileSync } from 'node:fs';
import { Db } from './db.js';
import { Clock } from './clock.js';
import { formatConfigError, loadConfig } from './config.js';
import { buildApp } from './server.js';
import { tick } from './worker.js';
import { providersFromEnv } from './auth.js';
import { GraphAuth, GraphProvider } from './providers/graph.js';
import { GmailProvider, GoogleTokens } from './providers/gmail.js';
import { MultiProvider } from './providers/multi.js';
import { ConsoleNotifier, GraphNotifier, SmtpNotifier } from './domain/notifiers.js';
import type { MailProvider } from './providers/types.js';

const env = process.env;
const need = (k: string): string => env[k] || (() => { throw new Error(`Chybí proměnná prostředí ${k}`); })();
const parseJson = (k: string) => { try { return JSON.parse(env[k]!); } catch { throw new Error(`${k} není platný JSON`); } };

const secret = need('SESSION_SECRET');
if (secret.length < 32) throw new Error('SESSION_SECRET musí mít aspoň 32 znaků (openssl rand -base64 32)');

// DATABASE_URL = skutečný PostgreSQL (doporučeno pro ostrý provoz, víc workerů); jinak PGlite na disku (jedna instance)
const db = env.DATABASE_URL ? await (await import('./db.postgres.js')).PostgresDb.connect(env.DATABASE_URL) : await Db.open(env.DATA_DIR ?? './.pgdata');
const configFile = env.CONFIG_FILE ?? './config.json';
try {
  await loadConfig(db, JSON.parse(readFileSync(configFile, 'utf8')));
} catch (e) {
  console.error(`Nelze načíst ${configFile}:\n${formatConfigError(e)}`);
  await db.close();
  process.exit(1);
}

const by: Record<string, MailProvider> = {};
let graphAuth: GraphAuth | undefined;
if (env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET) {
  graphAuth = new GraphAuth({ tenantId: env.MS_TENANT_ID, clientId: env.MS_CLIENT_ID, clientSecret: env.MS_CLIENT_SECRET });
  by.graph = new GraphProvider(graphAuth);
}
if (env.GOOGLE_CLIENT_ID || env.GOOGLE_SA_EMAIL) {
  by.gmail = new GmailProvider(new GoogleTokens({
    clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    refreshTokens: env.GMAIL_REFRESH_TOKENS ? Object.fromEntries(Object.entries(parseJson('GMAIL_REFRESH_TOKENS')).map(([k, v]) => [k.toLowerCase(), v as string])) : undefined,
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
if (!baseUrl.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(baseUrl)) console.warn('BASE_URL není https – přihlášení a cookies nebudou bezpečné.');
const clock = new Clock();
const app = buildApp({ db, clock, auth: { secret, baseUrl, providers }, trustProxy: env.TRUST_PROXY === 'true' });

const provider = new MultiProvider(by);
let running: Promise<void> | null = null;
function loop() {
  if (running) return running;
  running = tick(db, { provider, notifier, now: clock.now(), baseUrl })
    .then(() => undefined, (e) => console.error('tick selhal:', e))
    .finally(() => { running = null; });
  return running;
}
const timer = setInterval(loop, Math.max(5, Number(env.TICK_SECONDS ?? 30)) * 1000);
void loop();

// řádné ukončení (docker stop, nasazení nové verze): dokončit rozběhnutý průchod, zavřít server i databázi
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, async () => {
  if (stopping) return;
  stopping = true;
  console.log(`${sig}: ukončuji…`);
  clearInterval(timer);
  const force = setTimeout(() => process.exit(1), 25_000);
  try { await running; await app.close(); await db.close(); } catch (e) { console.error(e); }
  clearTimeout(force);
  process.exit(0);
});

await app.listen({ port: Number(env.PORT ?? 3000), host: '0.0.0.0' });
console.log(`LeadWatch běží na ${baseUrl} · poskytovatelé pošty: ${Object.keys(by).join(', ') || 'žádný'} · upozornění: ${env.NOTIFY_MODE ?? 'log'}`);
