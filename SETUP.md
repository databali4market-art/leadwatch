# Zapojení LeadWatch na skutečné schránky

Kód je hotový (Graph + Gmail čtení, odesílání upozornění, přihlášení, konfigurace). **Na živých službách ještě neběžel**
(pokryto jen testy s mockovanými odpověďmi) – počítejte s drobnými opravami při prvním spuštění.

Postup: 1) zvolte poštu → 2) vytvořte přístupy → 3) `config.json` → 4) proměnné prostředí → 5) spusťte → 6) vyzkoušejte.

## 1. Jaký scénář
| Scénář | Co potřebujete | Poznámka |
|---|---|---|
| **A. Gmail (osobní nebo Workspace), nejrychlejší** | Google Cloud projekt zdarma | OAuth v „testing" režimu: až 100 testerů, bez ověření aplikace; refresh token vyprší za 7 dní, dokud je aplikace v testing režimu (pak ho znovu získáte skriptem). |
| **B. Microsoft 365** | Tenant s právy správce (např. vývojářský tenant) | Odpovídá návrhu v dokumentu. Osobní outlook.com **nejde**. |

Můžete použít oba najednou (u každé schránky v configu je `provider`).

## 2A. Gmail
1. https://console.cloud.google.com → nový projekt → *APIs & Services → Library* → zapnout **Gmail API**.
2. *OAuth consent screen*: typ External, stav **Testing**, přidat **Test users** (e-maily schránek, které budete číst, a lidí, kteří se budou přihlašovat).
3. *Credentials → Create credentials → OAuth client ID*:
   - typ **Desktop app** (pro získání tokenů schránek) → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   - volitelně druhý typu **Web application** pro přihlášení do aplikace, redirect URI `https://VAŠE-ADRESA/auth/callback`
     (jinak použijte jeden klient typu Web a upravte skript).
4. Token pro každou čtenou schránku (na svém počítači, přihlaste se jako ta schránka):
   ```bash
   GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… node scripts/gmail-token.mjs
   ```
   Výsledek složte do `GMAIL_REFRESH_TOKENS='{"poptavky@firma.cz":"…","kolega@firma.cz":"…"}'`.
   Čte se jen `gmail.readonly`; u schránek typu `agent` se zpracovává jen složka Odeslané.

## 2B. Microsoft 365
1. https://entra.microsoft.com → *App registrations → New* (single tenant). Poznamenat `MS_TENANT_ID` (**Directory (tenant) ID – GUID**, ne název domény; bez něj se přihlášení přes Microsoft z bezpečnostních důvodů nezapne), `MS_CLIENT_ID`.
2. *Certificates & secrets* → nový secret → `MS_CLIENT_SECRET`.
3. *API permissions → Microsoft Graph → Application permissions*: **Mail.Read**, **Mail.Send** (odesílání upozornění) → *Grant admin consent*.
4. **Zužte přístup jen na vybrané schránky** (jinak app čte celý tenant!): Exchange Online – Application Access Policy
   (`New-ApplicationAccessPolicy`) nebo aktuální doporučený nástupce (RBAC for Applications) – ověřte v dokumentaci Microsoftu.
5. Pro přihlášení: *Authentication → Add platform → Web*, redirect URI `https://VAŠE-ADRESA/auth/callback`; delegovaná oprávnění `openid email profile`.

## 3. `config.json`
Zkopírujte `config.example.json` → `config.json` (je v `.gitignore`, **nedávat do repa**) a upravte uživatele, schránky,
pravidla a lhůty. E-mail uživatele musí odpovídat účtu, kterým se přihlásí. Konfigurace se při startu zapíše do databáze
(kurzory schránek zůstávají; při změně adresy schránky se kurzor vynuluje). Při chybě (např. překlep v id řešitele)
aplikace nenastartuje a vypíše, co je špatně.

**Odebrání z konfigurace** (po restartu): uživatel se deaktivuje – nepřihlásí se, nedostává upozornění ani poptávky
(eskalace jdou jeho vedoucímu), historie zůstane. Schránka se přestane číst. Pravidla, tokeny webhooků a odchozí
webhooky se smažou. Při odchodu zaměstnance tedy stačí ho odebrat a restartovat.

**Odpovědi ze sdílené schránky**: odpovídá-li se zákazníkům přímo ze sdílené schránky, přidejte ji podruhé jako `agent`
(bez `userId`), aby se četla i její Odeslaná pošta:
```json
{ "id": "mb-intake-sent", "provider": "graph", "address": "poptavky@firma.cz", "purpose": "agent" }
```

## 4. Proměnné prostředí
| Proměnná | Význam |
|---|---|
| `SESSION_SECRET` | **Povinná**, aspoň 32 znaků (`openssl rand -base64 32`). |
| `BASE_URL` | Veřejná adresa, např. `https://leadwatch.example.com` (kvůli přihlášení). |
| `CONFIG_FILE`, `DATA_DIR` | Cesta ke configu (výchozí `./config.json`) a k datům (`./.pgdata`, **zálohovat**). |
| `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET` | Microsoft (čtení pošty, přihlášení, odesílání). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GMAIL_REFRESH_TOKENS` | Google (čtení pošty, přihlášení). Alternativně Workspace: `GOOGLE_SA_EMAIL`, `GOOGLE_SA_KEY` (domain-wide delegation). |
| `NOTIFY_MODE` | `graph` (+ `NOTIFY_FROM` = servisní schránka), `smtp` (+ `SMTP_URL`, `NOTIFY_FROM`), nebo nic = jen do logu. |
| `DATABASE_URL` | Skutečný PostgreSQL (`postgresql://…`), doporučeno pro ostrý provoz; bez ní se použije PGlite na disku (`DATA_DIR`). |
| `TRUST_PROXY` | `true`, když běží za reverzní proxy / load balancerem (aby fungovaly limity podle IP). |
| `TICK_SECONDS` | Interval workeru (výchozí 30). |

SMTP např. Gmail s heslem aplikace: `SMTP_URL=smtps://uzivatel%40gmail.com:HESLO@smtp.gmail.com`.

## 5. Spuštění
```bash
npm install && npm start            # lokálně
docker build -t leadwatch . && docker run -p 3000:3000 -v $PWD/data:/data -v $PWD/cfg:/config --env-file .env leadwatch
```
Přihlášení vyžaduje **HTTPS adresu dostupnou z internetu** (hosting, nebo pro zkoušku tunel typu Cloudflare Tunnel / ngrok).
S PostgreSQL (`docker compose up -d --build`, viz `docker-compose.yml` a `.env.example`) lze spustit víc instancí: schránky se zamykají, eskalace se nezdvojí. S PGlite jen jedna instance.
Monitoring: `GET /healthz` vrací 503, když worker 3 minuty neproběhl – napojte na UptimeRobot / Azure Monitor.

## 6. Vyzkoušení
1. Otevřete `BASE_URL` → přihlásit → uvidíte seznam (prázdný).
2. Pošlete na intake schránku zprávu s tělem např.
   ```
   Jméno: Jan Test
   E-mail: jan@example.com
   Telefon: +420 777 000 000
   Zpráva: Dotaz na nový vůz
   ```
   (čte se jen pošta **od okamžiku připojení**, starší se ignoruje). Do ~30 s by měl lead vzniknout a řešitel dostat upozornění.
3. Z osobní schránky řešitele odpovězte na `jan@example.com` → lead přejde do „Odpovězeno" a lhůta se zastaví.
4. Pro rychlé vyzkoušení eskalací dejte v configu krátké kroky (`afterMin` 2, 5, 10) a `"always": true`.
5. Webhook: `curl -XPOST https://VAŠE-ADRESA/ingest/<token> -H 'content-type: application/json' -d '{"submissionId":"1","name":"Jan","email":"jan@example.com","message":"Test"}'`.
6. Stav schránek vidíte v UI vpravo nahoře; chyby synchronizace jsou ve sloupci `mailboxes.last_error`.

Ukončení: aplikace na `SIGTERM` dokončí rozběhnutý průchod workeru a zavře databázi (bezpečné pro `docker stop` i nasazení nové verze).

## Co zatím chybí / na co si dát pozor
- Nezkoušeno na živých API (zejména filtr data u Odeslaných v Graph a limity); první běh může odhalit chyby.
- Nově v configu: `retentionDays` (tenant), `silenceHours` (schránka intake), `hmacSecret` (zdroj webhooku), `webhooks` (odchozí do CRM) – viz `config.example.json`.
- Čtete skutečnou poštu: u cizích schránek jen s vědomím jejich majitelů.
- `config.json`, `.env`, tokeny a klíče nikdy do (veřejného!) repa.
