# Revize aplikace a doporučení (stav po 2. kole)

Co jsem při průchodu našel, co je opraveno v kódu a co zbývá. Čísla FR odpovídají zadání (koncept 0.2).

## 1. Nálezy a řešení

| # | Nález | Dopad | Stav |
|---|---|---|---|
| 1 | Jediný pokus o sync a žádná ochrana proti souběhu – dva workery by četly tutéž schránku, po chybě se dotazovalo dál bez pauzy | duplicitní práce, tlučení do API, riziko omezení od poskytovatele | ✅ nájem (lease) na schránku, exponenciální odklad 30 s … 15 min, respektuje Retry-After |
| 2 | Pád workeru byl neviditelný („alarm mimo aplikaci" jen v zadání) | poptávky se tiše přestanou hlídat | ✅ heartbeat + `GET /healthz` (503 po 3 min bez průchodu) pro externí monitoring; docker healthcheck |
| 3 | Rozbitý formulář / spam filtr = ticho, nikdo nic neví | ztracené poptávky bez alarmu | ✅ detekce ticha (`silenceHours` u schránky) |
| 4 | Webhook jen s tokenem v URL, bez limitů, neomezená velikost polí | únik tokenu = cizí leady, zahlcení | ✅ volitelný podpis HMAC-SHA256, limit 120 req/min, limity polí, tělo ≤ 256 kB, čas z budoucnosti se opraví |
| 5 | Chybějící bezpečnostní hlavičky, inline skripty v UI | XSS/clickjacking | ✅ striktní CSP (`script-src 'self'`), X-Frame-Options, nosniff, no-store na API, limit pokusů o přihlášení |
| 6 | Žádný export ani výmaz údajů (GDPR) | právní blokace nasazení | ✅ export a výmaz leadu (jen majitel), záznam o akci bez osobních údajů (`tenant_audit`) |
| 7 | Surové zprávy se držely navždy | zbytečné riziko, GDPR | ✅ retence (`retentionDays`), úklid odeslaných upozornění |
| 8 | Žádné reporty (FR-18), vedení nevidí dodržení lhůt | hlavní hodnota produktu pro vedení | ✅ Reporty: medián, P90, dodržení lhůt, podle osob/oddělení/dnů |
| 9 | Integrace do CRM jen v plánu (FR-16) | klienti s CRM ho nepřijmou jako „další ostrov" | ✅ odchozí webhooky podepsané HMAC, fronta s opakováním |
| 10 | Upozornění bez odkazu na poptávku | zbytečné kliky, pomalejší reakce | ✅ odkaz `…/#lead=<id>` v každém e-mailu, UI ho otevře přímo |
| 11 | Jen PGlite (1 proces) | nelze víc workerů, slabší provoz | ✅ `DATABASE_URL` → skutečný PostgreSQL (ověřeno testem přes síťový protokol), migrace pod zámkem |
| 12 | Schéma bez verzování | každá změna = ruční zásah | ✅ migrace (`schema_migrations`) |
| 13 | UI: jen seznam, bez hledání/řazení, `alert()`, bez klávesnice, bez a11y | pomalá práce obchodníků | ✅ viz kap. 3 |

## 2. Doporučení podle typu klienta (jak řešení „ušít")

| Klient | Doporučené nasazení | Proč / na co si dát pozor |
|---|---|---|
| **Malá firma, 5–20 lidí, Google Workspace / Gmail** | Gmail provider, přihlášení Google, SMTP nebo Gmail upozornění, PGlite nebo malý PostgreSQL | Rychlé zavedení. Čtení Gmailu je „restricted" scope – ověřit u Googlu, zda pro tento model nebude nutné ověření aplikace a roční audit (kap. 11 dokumentu). Do ověření pilot v „testing" režimu. |
| **Firma na Microsoft 365** (autosalony) | Graph provider s aplikačním oprávněním + zúžení na vybrané schránky, přihlášení přes Entra ID, upozornění přes Graph | Doporučená primární cesta. Povinně zúžit přístup (Application Access Policy / RBAC for Applications). Ověřit filtr Odeslaných na živém tenantu. |
| **Má web, který umí webhook** | Webhook jako primární zdroj + e-mail jako záloha, HMAC podpis | Přesnější data, nezávislé na doručení pošty, sloučení duplicit je hotové. |
| **Má CRM (Pipedrive, HubSpot, Salesforce, Raynet…)** | Odchozí webhooky → n8n/Zapier/Make nebo vlastní endpoint | LeadWatch zůstává „hlídač", CRM drží obchodní proces. Není potřeba měnit nástroje. |
| **Větší klient / přísná compliance** | Vlastní PostgreSQL v EU, samostatná instance, retence, penetrační test, zpracovatelská smlouva | Izolace dat (vlastní instance je jednodušší než RLS), jasný retenční limit. |
| **Pobočky s různou pracovní dobou** | Víc SLA politik + pravidla směrování s `policyId` | Dnes jedna časová zóna na klienta; pracovní doba je na politice. |

## 3. UX/UI – co se změnilo
- Navigace Poptávky / Reporty / Nastavení (podle role), řazení podle naléhavosti (po lhůtě nahoře), hledání, filtr řešitele.
- Detail v bočním panelu: kontakty jako odkazy (`mailto:`, `tel:`), „Odpovědět e-mailem", poznámky, historie v lidské řeči, zdroj poptávky, další upozornění.
- Prázdný stav jako návod pro první spuštění, skeletony při načítání, banner při výpadku spojení, toasty místo `alert()`.
- Klávesnice: `j`/`k`, `Enter`, `c`, `/`, `Esc`, `?`. Titulek karty ukazuje počet čekajících.
- Přístupnost: role a popisky, focus ring, focus v panelu a jeho návrat, `prefers-reduced-motion`.
- Tmavý režim (auto + přepínač). **Značka klienta**: `theme.css` + `BRAND` v `app.js`; vše ostatní se dopočítá.
- Čtenářsky bezpečné: obsah e-mailů se vkládá jen jako text.

## 4. Co zbývá (nelze udělat jen v kódu / další kolo)
1. **Živé ověření** Graph a Gmail (na testovacích účtech) – jediná část bez reálného testu.
2. **Správa konfigurace v UI** (dnes `config.json` + restart). Pro víc klientů bude potřeba admin rozhraní a onboarding (FR-15).
3. **Více klientů v jedné instanci**: kód je tenant-aware, chybí row-level security v PostgreSQL jako druhá obrana a přihlášení rozlišené podle tenantu.
4. **Lokalizace** (UI i upozornění jsou česky; slovenština/angličtina = slovník textů).
5. **Rozhodnutí z kap. 13 zadání**: vlastní lhůta po „Převzato", cenový model, RPO/RTO, retence, rozsah penetračního testu.
6. **Telefonní integrace** (ústředna) – dnes ruční zápis; největší zdroj falešných poplachů.
7. **Odesílání upozornění jinými kanály** (Teams, SMS) – rozhraní `Notifier` je připravené.
8. **Monitoring**: `/healthz` je k dispozici, chybí napojení na alerting (UptimeRobot/Azure Monitor) a metriky.
