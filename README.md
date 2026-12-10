# LeadWatch – prototyp

Hlídač poptávek nad e-mailem: zachytí poptávku (schránka / webhook), přiřadí ji řešiteli,
hlídá lhůtu v pracovní době a eskaluje (řešitel → vedoucí → majitel), dokud někdo nereaguje.
Vychází z dokumentu *LeadWatch – zadání a technická dokumentace (koncept 0.2)*.

## Živé demo

https://databali4market-art.github.io/leadwatch/ – celý backend (PGlite) běží přímo v prohlížeči, data jsou jen v paměti
vaší karty (každý má vlastní kopii, po obnovení stránky se smažou). Sestavení: `npm run build:pages` → `docs/`.

## Přizpůsobení značce klienta

Barvy, zaoblení a písmo jsou v jednom souboru `public/theme.css` (hlavně `--brand` a `--brand-ink`), název a logo v `BRAND` na začátku skriptu v `public/index.html`. Odstíny se dopočítají. Rychlé vyzkoušení bez editace: přidej `?brand=e4002b` k adrese, nebo použij vzorníky v panelu Simulace.

## Spuštění

```bash
npm install
npm test          # 80 testů (včetně skutečného PostgreSQL ovladače) nad PGlite (PostgreSQL v procesu)
npm run typecheck
npm run demo      # http://localhost:3000, webhook token: demo-token
```

Demo běží s 24/7 lhůtou a simulovanou poštou; panel „Simulace" v UI umí poslat formulář,
odpověď obchodníka, posunout čas (+31 min / +90 min / +6 h) a vyvolat výpadek pošty.
Přihlášení je jen vývojové (hlavička `x-user-id`, přepínač v UI).

Webhook:

```bash
curl -XPOST localhost:3000/ingest/demo-token -H 'content-type: application/json' \
  -d '{"submissionId":"1","name":"Jan","email":"jan@example.com","subject":"nové vozy","message":"Dotaz"}'
```

## Přehled revize a doporučení

Viz **[REVIEW.md](REVIEW.md)**: nálezy, co je opraveno, doporučení podle typu klienta, co zbývá.

## Ostrý provoz na skutečných schránkách

Viz **[SETUP.md](SETUP.md)** – Gmail i Microsoft 365, přihlášení přes Google/Microsoft, odesílání upozornění, `npm start`.

## Co prototyp pokrývá (čísla = FR ze zadání)

| FR | Stav | Kde |
|---|---|---|
| FR-3 webhook, idempotence | ✅ | `src/server.ts`, `domain/leads.ts` |
| FR-4 parsování kontaktu, nerozpoznané se nezahodí | ✅ | `domain/parsing.ts` |
| FR-5 směrování, rozdělení podle vytížení | ✅ | `domain/routing.ts` |
| FR-6 stavy | ✅ | `domain/leads.ts` |
| FR-7 SLA v pracovní době, české svátky, eskalace | ✅ | `domain/sla.ts`, `escalation.ts` |
| FR-8 detekce odpovědi z Odeslaných (obsah se neukládá) | ✅ (simulovaná pošta) | `domain/ingest.ts` |
| FR-9 „Zpracovávám", zápis telefonátu | ✅ API + UI | `domain/leads.ts` |
| FR-10 audit | ✅ | `lead_events` |
| FR-11 outbox s opakováním (8 pokusů) | ✅ (jen `MemoryNotifier`) | `domain/notifier.ts` |
| FR-12 opětovné spuštění lhůty | ✅ | `ingest.ts` |
| FR-13 webové rozhraní | ✅ seznam, detail, přehled pro vedení, nastavení (jen čtení) | `public/` |
| FR-18 reporty podle osob a oddělení, volitelné období, CSV | ✅ | `GET /api/reports`, záložka Přehled |
| Alarm nesynchronizující se schránky (15 min / 6 h) | ✅ | `escalation.ts` |
| Sloučení e-mail + webhook (10 min okno) | ✅ | `domain/leads.ts` |

## Co v prototypu NENÍ (záměrně)

- **Microsoft Graph a Gmail provider** jsou napsané (`src/providers/`) a otestované jen proti simulovaným odpovědím;
  na živých službách neběžely.
- Onboarding klienta v UI (konfigurace je v `config.json`), row-level security v databázi.
- Napojení `/healthz` na externí alerting (UptimeRobot, Azure Monitor) – endpoint je hotový.
- Víc klientů (tenantů) v jedné instanci přes UI; kód je tenant-aware, přihlášení zatím jen pro jednoho klienta.
