# Revize aplikace a doporučení (stav po 3. kole)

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

## 1b. Nálezy 3. kola (pečlivý průchod kódu proti zadání 0.2)

| # | Nález | Dopad | Stav |
|---|---|---|---|
| 14 | **Odebrání z `config.json` nic nevypnulo**: odebraný uživatel se dál přihlásil a dostával poptávky, odebrané pravidlo dál směrovalo, starý token webhooku dál přijímal data, odebraný odchozí webhook dál dostával osobní údaje | bezpečnost (odchod zaměstnance), únik dat, nefunkční změny konfigurace | ✅ uživatelé, schránky a SLA se deaktivují (historie zůstává), pravidla, tokeny a odchozí webhooky se smažou; čekající upozornění deaktivovaným se neodešlou |
| 15 | Konfigurace bez kontroly vazeb (překlep v `assigneeIds`, `policyId`, `managerId`), bez SLA politiky → pád při první poptávce | tiše nefunkční přiřazování/eskalace | ✅ validace vazeb, rostoucích kroků, časové zóny, povinného `owner`; čitelná chyba při startu |
| 16 | Outbox upozornění a odchozí webhooky **nebyly bezpečné pro víc workerů** (oba by poslaly totéž) – v rozporu s kap. 5 | dvojitá upozornění | ✅ zabrání dávky přes `FOR UPDATE SKIP LOCKED` + 5min nájem; totéž pro alarmy zdraví/ticha a retenci |
| 17 | Schránka, která se od připojení **nikdy nesynchronizovala** (špatné oprávnění), nevyvolala alarm | poptávky se tiše nehlídají – přesně scénář z kritéria přijetí č. 4 | ✅ alarm i bez první úspěšné synchronizace, s textem chyby |
| 18 | Zápis telefonátu u uzavřené poptávky ji vrátil do „Odpovězeno" | rozbité reporty (vyhráno zmizí) | ✅ u uzavřené jen záznam v historii |
| 19 | Zákazník, který napíše podruhé dřív, než mu někdo odpoví, založil **duplicitní poptávku** | dvojí práce, zkreslené reporty | ✅ připojí se k otevřené poptávce jako „Zákazník napsal další zprávu" |
| 20 | Směrování podle pravidel zahrnovalo i jméno a e-mail zákazníka (pravidlo „nov" chytlo pana Nováka) | chybné přiřazení | ✅ směruje se jen podle předmětu, zprávy a ostatních polí |
| 21 | Microsoft přihlášení bez pevného tenantu přijímalo neověřený claim `email` z libovolného tenantu (typ útoku *nOAuth*) | převzetí účtu | ✅ Microsoft přihlášení jen s `MS_TENANT_ID` a kontrolou `tid`/`iss` |
| 22 | CSRF jen přes `SameSite=Lax` | slabší ochrana akcí | ✅ navíc kontrola `Origin` / `Sec-Fetch-Site` u všech změnových požadavků |
| 23 | Graph: vypršený delta token (410) = schránka trvale v chybě | výpadek příjmu | ✅ automatický nový delta dotaz od poslední synchronizace s přesahem 1 h |
| 24 | **Soukromí**: z Odeslaných se stahoval i obsah zpráv (Graph `body`, Gmail `format=full`), zadání slibuje „jen metadata" | v rozporu s kap. 8 a právním posouzením | ✅ Graph bez `body`, Gmail `format=metadata`; přidány i skryté kopie (Bcc) pro detekci odpovědi |
| 25 | Gmail obnova po 404 četla jen prvních 100 zpráv; 429/503 bez Retry-After | ztráta zpráv při delším výpadku | ✅ stránkování, Retry-After (sekundy i datum), časové limity všech volání |
| 26 | Parser: HTML formuláře (tabulky, `<style>`), popisky s hvězdičkou / bez diakritiky / na samostatném řádku, víceřádková zpráva; **datum „2026-12-08 10:15" se bralo jako telefon** | špatné kontakty | ✅ převod HTML→text, rozšířené popisky (CZ/SK/EN), jméno + příjmení, kontrola telefonu |
| 27 | Přeposlání kolegovi se nezapisovalo do auditu (zadání kap. 3) | chybí stopa | ✅ záznam „Přeposláno kolegovi", lhůta běží dál |
| 28 | Seznam v UI vracel jen 500 nejnovějších – staré nevyřízené poptávky z „Čeká na reakci" zmizely | přehlédnutá poptávka | ✅ otevřené vždy všechny, uzavřené 90 dní |
| 29 | Přehled pro vedení (zadání kap. 2): chyběl seznam osob s tím, **kolik vyřešily za období a co nemají vyřešené** | hlavní požadavek vedení | ✅ „Přehled": stav teď + za období, tabulka řešitelů (přiřazeno, vyřešeno, medián, v lhůtě / čeká teď, rozpracováno, po lhůtě, nejstarší), volba období (dnes, 7/30/90 dní, měsíc, vlastní), export CSV, proklik na poptávky osoby |
| 30 | Provoz: bez řádného ukončení (SIGTERM přes `npx` nedošel), Docker obraz jako root a **`COPY . .` by do obrazu přibalil `.env` a `config.json`** | únik tajemství, poškození dat PGlite | ✅ `.dockerignore`, běh jako `node`, healthcheck, řádné ukončení (dokončí průchod, zavře DB), kontrola délky `SESSION_SECRET` |

Testy: 80 (nové v `test/review.test.ts`).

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
0. **Odpovědi ze sdílené schránky**: aby se poznala i odpověď odeslaná přímo ze sdílené schránky (`poptavky@`), přidejte ji v configu podruhé s `"purpose": "agent"` (čte se její Odeslaná pošta). Viz SETUP.md.
1. **Živé ověření** Graph a Gmail (na testovacích účtech) – jediná část bez reálného testu.
2. **Správa konfigurace v UI** (dnes `config.json` + restart). Pro víc klientů bude potřeba admin rozhraní a onboarding (FR-15).
3. **Více klientů v jedné instanci**: kód je tenant-aware, chybí row-level security v PostgreSQL jako druhá obrana a přihlášení rozlišené podle tenantu.
4. **Lokalizace** (UI i upozornění jsou česky; slovenština/angličtina = slovník textů).
5. **Rozhodnutí z kap. 13 zadání**: vlastní lhůta po „Převzato", cenový model, RPO/RTO, retence, rozsah penetračního testu.
6. **Telefonní integrace** (ústředna) – dnes ruční zápis; největší zdroj falešných poplachů.
7. **Odesílání upozornění jinými kanály** (Teams, SMS) – rozhraní `Notifier` je připravené.
8. **Monitoring**: `/healthz` je k dispozici, chybí napojení na alerting (UptimeRobot/Azure Monitor) a metriky.
