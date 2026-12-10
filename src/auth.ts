/** Přihlášení přes OIDC (Google, Microsoft) + podepsaná session cookie. Uživatel se musí shodovat e-mailem s tabulkou users. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface OidcProvider { id: 'google' | 'microsoft'; label: string; authorize: string; token: string; clientId: string; clientSecret: string; tenant?: string }
export interface AuthConfig { secret: string; baseUrl: string; providers: OidcProvider[] }

const mac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('base64url');
export function sign(secret: string, payload: object): string {
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${p}.${mac(secret, p)}`;
}
export function verify<T = any>(secret: string, v: string | undefined): T | null {
  if (!v) return null;
  const [p, m] = v.split('.');
  if (!p || !m) return null;
  const a = Buffer.from(m), b = Buffer.from(mac(secret, p));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const o = JSON.parse(Buffer.from(p, 'base64url').toString());
    return o.exp && o.exp < Date.now() / 1000 ? null : o;
  } catch { return null; }
}

export const parseCookies = (h?: string) => Object.fromEntries((h ?? '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
export const cookie = (name: string, value: string, o: { maxAge: number; secure: boolean }) =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${o.maxAge}${o.secure ? '; Secure' : ''}`;

export function providersFromEnv(env: NodeJS.ProcessEnv): OidcProvider[] {
  const out: OidcProvider[] = [];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
    out.push({ id: 'google', label: 'Google', authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET });
  // Microsoft jen s pevně daným tenantem: u víceklientského přihlášení („organizations") by šlo podvrhnout
  // neověřený claim email/preferred_username z cizího tenantu (útok typu nOAuth).
  if (env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.MS_TENANT_ID) {
    const tenant = env.MS_TENANT_ID;
    out.push({ id: 'microsoft', label: 'Microsoft', authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, clientId: env.MS_CLIENT_ID, clientSecret: env.MS_CLIENT_SECRET, tenant });
  }
  return out;
}

export function startLogin(cfg: AuthConfig, id: string) {
  const p = cfg.providers.find((x) => x.id === id);
  if (!p) return null;
  const state = randomBytes(16).toString('base64url'), nonce = randomBytes(16).toString('base64url');
  const url = `${p.authorize}?` + new URLSearchParams({ client_id: p.clientId, response_type: 'code', scope: 'openid email profile', redirect_uri: `${cfg.baseUrl}/auth/callback`, state, nonce, ...(p.id === 'google' ? { prompt: 'select_account' } : {}) });
  return { url, cookie: sign(cfg.secret, { state, nonce, provider: p.id, exp: Math.floor(Date.now() / 1000) + 600 }) };
}

/** Dokončení přihlášení: výměna kódu, kontrola id_tokenu (přijatého přímo od poskytovatele přes TLS). Vrací ověřený e-mail. */
export async function finishLogin(cfg: AuthConfig, flowCookie: string | undefined, q: { code?: string; state?: string }, f: typeof fetch = fetch): Promise<string> {
  const flow = verify<{ state: string; nonce: string; provider: string }>(cfg.secret, flowCookie);
  if (!flow || !q.code || flow.state !== q.state) throw new Error('neplatný stav přihlášení');
  const p = cfg.providers.find((x) => x.id === flow.provider);
  if (!p) throw new Error('neznámý poskytovatel');
  const r = await f(p.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: q.code, client_id: p.clientId, client_secret: p.clientSecret, redirect_uri: `${cfg.baseUrl}/auth/callback`, grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(15_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.id_token) throw new Error('výměna kódu selhala');
  const c = JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64url').toString());
  if (c.aud !== p.clientId || c.nonce !== flow.nonce || c.exp < Date.now() / 1000) throw new Error('neplatný id_token');
  if (p.id === 'google') {
    if (c.iss !== 'https://accounts.google.com' && c.iss !== 'accounts.google.com') throw new Error('neplatný vydavatel');
    if (!c.email_verified) throw new Error('e-mail není ověřený');
  } else {
    if (!/^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]+\/v2\.0$/.test(c.iss)) throw new Error('neplatný vydavatel');
    if (!p.tenant || c.tid !== p.tenant || !c.iss.includes(`/${p.tenant}/`)) throw new Error('cizí tenant');
  }
  const email = String(c.email ?? c.preferred_username ?? '').toLowerCase();
  if (!email) throw new Error('chybí e-mail');
  return email;
}
