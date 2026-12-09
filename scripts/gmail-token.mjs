// Získá refresh token pro čtení Gmailu (OAuth „testing" režim, osobní Gmail).
// Použití: GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… node scripts/gmail-token.mjs
// Spouští se na VAŠEM počítači. V Google Cloud musí být OAuth klient typu „Desktop app".
import http from 'node:http';
import { exec } from 'node:child_process';
const id = process.env.GOOGLE_CLIENT_ID, secret = process.env.GOOGLE_CLIENT_SECRET;
if (!id || !secret) { console.error('Nastavte GOOGLE_CLIENT_ID a GOOGLE_CLIENT_SECRET'); process.exit(1); }
const port = 53682, redirect = `http://127.0.0.1:${port}`;
const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
  client_id: id, redirect_uri: redirect, response_type: 'code', access_type: 'offline', prompt: 'consent',
  scope: 'https://www.googleapis.com/auth/gmail.readonly openid email' });
const srv = http.createServer(async (req, res) => {
  const code = new URL(req.url, redirect).searchParams.get('code');
  if (!code) { res.end('čekám…'); return; }
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code' }) });
  const j = await r.json();
  const email = j.id_token ? JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64url')).email : '(neznámý)';
  res.end('Hotovo, vraťte se do terminálu.');
  console.log(j.refresh_token ? `\nSchránka: ${email}\nRefresh token (tajné, nedávat do repa!):\n${j.refresh_token}\n\nDo GMAIL_REFRESH_TOKENS přidejte: {"${email}":"<token>"}` : `Chyba: ${JSON.stringify(j)}`);
  srv.close();
});
srv.listen(port, '127.0.0.1', () => { console.log('Otevírám prohlížeč…\n' + url); exec(`${process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open'} "${url}"`); });
