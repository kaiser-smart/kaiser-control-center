# Denní přehled datových schránek

## Rozsah

Samostatný cloudový přehled byl schválen 2. 12. 2026. Posílá jeden společný e-mail pěti schváleným interním příjemcům. Odesílatelem je **Šarlota Kaiser <sarlota@kaiserservis.cz>**. Konkrétní adresy příjemců patří pouze do chráněné serverové konfigurace.

- Po–Pá v 09:00 `Europe/Prague`; v sobotu ani v neděli se neposílá.
- Út–Pá zahrnuje předchozí kalendářní den, pondělí pátek až neděli.
- Interval je od místní půlnoci včetně do následující půlnoci bez koncového okamžiku. Přechody letního času se převádějí pro každou hranici samostatně.
- Zahrnuje všechny současné i budoucí schránky v DS+ a pouze přijaté zprávy; seznam schránek není pevně zakódovaný.
- Pokud je kontrola úplná a zprávy nejsou žádné, odešle se oznámení o nulovém počtu.
- Schránka bez úspěšné synchronizace za posledních 45 minut je výslovně neověřená. Dostupná uložená data se mohou odeslat jako **neúplný přehled**. Selhání databáze nebo neúplné stránkování zastaví sestavení.
- Neoznačuje zprávy jako přečtené, nemění jejich pracovní stav a nevolá ISDS. Používá existující cloudovou synchronizaci DS+.
- Běžné přeposílání a odesílání přes ISDS nadále vyžaduje potvrzení uživatele.

Grafika používá Quicksand se zálohou Arial/Helvetica/sans-serif, tmavou hlavičku, světlé tělo a **bílý text všech tlačítek**. Externí webové písmo se nemusí načíst v každém poštovním klientu. Každá zpráva i každá dostupná příloha má vlastní odkaz; PDF používá náhled.

## Architektura a data

| Část | Umístění |
| --- | --- |
| Kalendář | `functions/_lib/data-box-digest-window.js` |
| Sestavení, claim a odeslání | `functions/_lib/data-box-daily-digest.js` |
| HTML a textová varianta | `functions/_lib/data-box-digest-email.js` |
| Přístupové odkazy | `functions/_lib/data-box-digest-links.js` |
| Interní POST | `/api/data-box-plus/internal-daily-digest` |
| Stav pro správce | `GET /api/data-box-plus/daily-digest-status` |
| Odvolání odkazů | `POST /api/data-box-plus/digest-links/revoke` |
| Cloudový plánovač | `workers/data-box-daily-digest-runner.js` |
| Konfigurace workeru | `wrangler.data-box-daily-digest-runner.toml` |

Schránky a jejich poslední stav načítá z `DB_CORE`; přijaté zprávy, přílohy, komunikaci a nové tabulky ukládá/čte v `DB_MESSAGES`. Obsah příloh zůstává v neveřejném R2 bindingu `SMART_ODPADY_DOCUMENTS`. Nezavádí zápisy do legacy databáze.

Nové migrace v doméně messages:

1. `0008_data_box_digest_links.sql` – omezené a odvolatelné odkazy, bez otevřených tokenů.
2. `0009_data_box_daily_digest.sql` – trvalý stav běhu a ochrana před duplicitou.

Katalog `database-table-domains.js` je vygenerovaný ze všech současných modulárních migrací. Regenerace současně doplňuje dříve chybějící existující tabulky CCS a hodnocení řidičů do jejich deklarované domény archive; nepřidává ani nepřesouvá jejich data.

## Produkční konfigurace

Funkce i worker jsou ve výchozím stavu **vypnuté**. Samotné začlenění zdrojů nezpůsobí odeslání.

| Binding / proměnná | Pages | Worker | Význam |
| --- | --- | --- | --- |
| `DATA_BOX_DAILY_DIGEST_ENABLED` | `true` pro aktivaci | `true` pro aktivaci | Obě strany mají vlastní vypínač |
| `DATA_BOX_DAILY_DIGEST_TOKEN` | secret | stejný secret | Samostatný náhodný token nejméně 32 znaků; nesdílet s jinými runnery |
| `DATA_BOX_DAILY_DIGEST_RECIPIENTS` | secret | — | Přesně pět různých schválených adres domény `kaiserservis.cz`, oddělených čárkou |
| `DATA_BOX_DIGEST_LINKS_ENABLED` | `true` | — | Povolení vydávání a otevírání omezených odkazů |
| `DATA_BOX_DAILY_DIGEST_LINK_TTL_DAYS` | volitelně `30` | — | Výchozí 30, povolený rozsah 1–90 dní |
| `SENDGRID_API_KEY` / stávající `EMAIL_API_KEY` | secret | — | Stávající ověřené odesílání přes SendGrid |
| `EMAIL_PROVIDER` | `sendgrid` | — | Lze vynechat, pokud je nastavený klíč SendGrid |
| `APP_BASE_URL` | `https://smart-odpady.ai` | `https://smart-odpady.ai` | Pouze důvěryhodný HTTPS origin |
| `DB_CORE`, `DB_MESSAGES` | stávající D1 bindingy | — | Aktuální modulární databáze |
| `SMART_ODPADY_DOCUMENTS` | stávající R2 binding | — | Neveřejné přílohy |

Použít zabezpečenou správu Cloudflare, nikoliv soubory v repozitáři, klientské proměnné, chat nebo příkazy se skutečnými hodnotami v historii. Veřejný repozitář neobsahuje seznam pěti adres ani tajný token. Ověřit existující oprávnění odesílatele v SendGrid.

Cron `*/5 7-8 * * MON-FRI` je v UTC. Worker i endpoint navíc kontrolují místní čas v Praze; první pokus je v 09:00. Další spuštění po pěti minutách v okně 09:00–09:59 mohou bezpečně zopakovat pouze selhání **před předáním** poskytovateli. Rozvrh funguje v zimním i letním čase a nevyžaduje otevřený počítač.

## Nasazení

1. V úplném checkoutu spustit cílené testy a běžné kontroly projektu. Změnu začlenit běžným procesem do aktuálního `main` a zachovat ochrany produkčního deploye.
2. Ověřit existující modulární migrace, následně aplikovat nové `0008` a `0009` do produkčního `SMART_ODPADY_MESSAGES` (`DB_MESSAGES`). Neaplikovat je do legacy databáze. Použít standardní migrační postup projektu a ověřit schéma čtením.
3. Nastavit serverovou konfiguraci se zapnutím denního přehledu stále na `false`.
4. Pages nasadit pouze přes `npm run deploy:pages:production`. Tento postup kontroluje čistý strom, větev, původ zdrojů, chráněné commity a build. Neobcházet jej přímým `wrangler pages deploy`.
5. Nasadit samostatný worker s konfigurací `wrangler.data-box-daily-digest-runner.toml` a sdíleným secret tokenem, zatím vypnutý. Tento worker nepotřebuje D1, R2 ani SendGrid klíč.
6. Přihlášený správce ověří stav přes `/api/data-box-plus/daily-digest-status`: příjemce, odesílatele, připravenost konfigurace, token, čas dalšího běhu a aktuálnost existující synchronizace DS+. Nepoužívat interní POST jako neškodný test: během odesílacího okna může skutečně odeslat e-mail.
7. Při provozní kontrole ověřit fungování veřejné route i otevření PDF na vzorové zprávě bez citlivého obsahu, revokaci a skutečné zobrazení e-mailu. Předprodukční testovací e-maily zachytávat izolovaným poskytovatelem, aby se nesmíchaly s pravidelným přehledem.
8. Nastavit `DATA_BOX_DAILY_DIGEST_ENABLED=true` na Pages i workeru. Při nasazení workeru výslovně zvolit tuto hodnotu; soubor TOML zůstává bezpečně vypnutý pro nechtěná opakovaná nasazení. Ponechat stejné tokeny na obou stranách.
9. Po prvním plánovaném běhu porovnat počet a období se zdrojem, potvrdit přijetí u SendGrid a samostatně ověřit skutečné doručení. Výsledek poskytovatele `202` není potvrzení doručení do cílových schránek.

Kontroly bez skutečného odesílání:

```sh
npm run test:data-box-daily-digest
npm run test:data-box-plus
npm run test:database-architecture
npm run build
```

Nové testy používají Node.js 24 a izolované SQLite/D1 adaptéry; žádný test nevolá skutečný SendGrid, ISDS, produkční D1 ani R2.

## Přímé odkazy a odvolání

Veřejná route `/datove-schranky-plus/prehled/<token>` zpřístupňuje obálku jediné přijaté zprávy a při vydání určené přílohy. Token má 256 bitů náhodnosti; databáze uchovává pouze SHA-256. Nezpřístupňuje interní historii, AI kontext, jiné zprávy ani akce v aplikaci. GET/HEAD jsou pouze pro čtení. Aktivní formáty příloh se stahují jako soubor; PDF lze otevřít inline.

Kdokoli drží odkaz, může jeho omezený obsah otevřít do expirace nebo odvolání. Přeposlání e-mailu proto předá i přístup. Není z něj veřejný seznam zpráv ani veřejné R2 úložiště.

Správce s `data-box-plus:manage` může ze stejného originu odeslat JSON obsahující právě jednu položku:

```json
{"runId":"ds-digest-YYYY-MM-DD"}
```

Tím odvolá všechny odkazy daného dne včetně předchozích pokusů. Alternativně `{"linkId":"<interní ID odkazu>"}` odvolá jediný odkaz. Zaznamená se skutečný ověřený uživatel a čas. Server odmítá cizí Origin, chybějící aktuální oprávnění, jiný typ obsahu a příliš velké tělo.

SendGrid click/open/subscription tracking je pro tuto zprávu vypnuté. Tokeny nejsou v auditní databázi, textu chyb ani aplikačních logách. Před aktivací zkontrolovat konfiguraci infrastrukturních HTTP logů a analytiky, aby nebyla ukládána plná cesta s bearer tokenem. Veřejné odpovědi používají `no-store`, `no-referrer`, zákaz indexace a omezenou CSP, bez externích skriptů.

## Běhy, opakování a provoz

Jedinečný klíč je pražské datum plánovaného běhu. Sestavení má časově omezený claim a kontrolu vlastníka. Před voláním SendGrid se trvale uloží stav `sending`.

| Stav | Význam | Automatické opakování |
| --- | --- | --- |
| `composing` | Přehled se sestavuje | Až po vypršení claimu, nejvýše tři pokusy |
| `failed` před odesláním | Přehled se nepodařilo sestavit | Jen při příznaku retryable, po pěti minutách |
| `sending` | Odeslání zahájeno, výsledek není trvale potvrzen | Nikdy |
| `accepted` | SendGrid vrátil 202 | Nikdy; doručení se ověřuje odděleně |
| `unknown` | Výsledek mohl být přijat, ale není jistý | Nikdy; ruční prověření u poskytovatele |
| `failed` po odmítnutí poskytovatelem | Poskytovatel požadavek odmítl | Nikdy |

Při nejasném výsledku nemažte záznam běhu a neresetujte jej kvůli opakování; nejprve je nutné zjistit stav u poskytovatele. Pokud mohl e-mail odejít, odkazy se automaticky neruší. Bezpečné selhání před odesláním ruší pouze odkazy svého konkrétního pokusu.

Pro zastavení dalších e-mailů vypnout `DATA_BOX_DAILY_DIGEST_ENABLED`. Pro okamžité zneplatnění všech těchto veřejných odkazů vypnout navíc `DATA_BOX_DIGEST_LINKS_ENABLED`; ostatní přihlášená práce s DS zůstává dostupná. Nedropovat migrační tabulky při rollbacku – chrání audit i zákaz duplicit.

## Co samotné testy nedokazují

Lokální testy dokazují výpočet období, databázové dotazy, ochrany souběhu, omezení odkazů, autentizaci správy a chování při simulovaných výsledcích poskytovatele. Nenahrazují kontrolu aktuálního produkčního schématu, přístupů, infrastrukturního logování, sestavení v plném checkoutu, skutečného PDF prohlížeče ani doručení e-mailu. Aktivaci a tyto výsledky je nutné evidovat podle skutečného nasazení, nikoliv odvozovat ze zdrojového kódu.
