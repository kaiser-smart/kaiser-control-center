# NAN-22 — jednoduché role a přímý nadřízený

Implementace schváleného zadání z [NAN-22](https://linear.app/nanolab/issue/NAN-22/smart-odpady-overit-hp-opravneni-a-zobrazeni-podle-roli), 14. 12. 2026. Práce začala na `0.1.939` / `1e22715d317f287566028ccacbc58cdd92948e4c`. Pokračování obnovilo ověřený patch proti `c5234d58f4f8d2fa10dd467a3b99468a550967c9` (Vistos #361) a přeneslo jej na aktuální main `889a322bb82294b8e6c29ee3250ffe741b743068` (Vistos #362), se zachováním obou souběžných oprav. Po přidání Vistos UI z `4e6ecc20fe219f78072c285c72a0c460d38aa4e7` (#363, `0.1.942`) je cílová verze nyní `0.1.944` v samostatné větvi `codex/nan-22-simple-access`; `0.1.941` již používá produkční Vistos.

Poslední sjednocení zachovává také `6580040e9f72af2625c9354f3db2a203e2d0ee41`: stav plánovače faktur (#364) a neořezané záložky Vistosu (#365).

## Pravidla

Na kartě je jedna pracovní role a jeden přímý nadřízený, doplněné souhrnem „Uvidí / Může / Schvaluje“. Přístupy včetně vytvoření/upsertu, role, starších grantů, nadřízeného a deaktivace spravuje pouze Admin. Management je zobrazen jako Vedení a nemá testovací administrátorskou výjimku.

| Role | Personální údaje | Úpravy personální agendy | Schvalování nepřítomnosti | Přístupy a účty |
| --- | --- | --- | --- | --- |
| Admin | Všichni, včetně dokumentů a prohlídek | Ano | Cizí žádosti | Ano |
| Vedení (`management`) | Všichni, včetně dokumentů a prohlídek | Ano, podle konkrétních oprávnění | Cizí žádosti | Ne |
| Kancelář | Personální agenda a dokumenty, bez strukturovaných prohlídek ostatních | Ano, podle konkrétních oprávnění | Přímí podřízení | Ne |
| Dispečer | Vlastní údaje + pracovní přehled přímých podřízených | Ne | Přímí podřízení | Ne |
| Garážmistr | Vlastní údaje + pracovní přehled přímých podřízených | Ne | Přímí podřízení | Ne |
| Řidič | Vlastní karta, dokumenty, prohlídky a žádosti | Vlastní žádost | Ne | Ne |
| Pracovník (`pracovnik`) | Vlastní karta, dokumenty, prohlídky a žádosti | Vlastní žádost | Ne | Ne |
| Pouze čtení (`readonly`) | Vlastní personální údaje | Ne | Ne | Ne |

Provozní moduly Vedení, Kanceláře, Dispečera, Garážmistra a Readonly zůstávají určeny centrálními rolemi v `src/permissions.js`. Řidič používá vlastní hlášení a přidělené trasy/vozidla; nemá obecné čtení firemního dashboardu, vozového parku, importů či automatizačních logů. Pracovník má vlastní zaměstnaneckou agendu. Zvláštní citlivé granty Vistosu zůstávají explicitní.

Role Pouze čtení dovoluje pouze akci `view`; starší kladný grant nemůže obnovit zápis ani správu. Regrese datových schránek proto oddělují oprávněného vedoucího s konkrétním grantem od Readonly se stejným historickým grantem, který musí zůstat odmítnutý.

Řidič a Pracovník mohou nahlásit problém a sledovat jen vlastní hlášení. Stejné vlastnictví chrání seznam, přímý detail i přílohy; SQL omezuje seznam ještě před limitem a cizí či interní příloha se odmítne před čtením R2. Nevzniká tím přístup k technické správě samooprav. Skutečné HTTP regrese pokrývají také podvrženou identitu reportéra, změnu práv v adresáři a neaktivní účet.

Podřízenost nevyplývá ze stejného textu oddělení. Vedoucí musí mít podporovanou vedoucí roli a skutečnou aktuální vazbu `managerId`. Vlastní žádost nelze schválit. Správce nemůže vypnout ani degradovat vlastní administrátorský účet, ani přes POST/upsert. Cyklus nadřízených, neaktivní či nevedoucí nadřízený jsou odmítnuté.

## Autorita a rozsah údajů

- Propojená zaměstnanecká karta přebírá roli, nadřízeného, oddělení a pozici z uživatelského adresáře. Prázdná hodnota adresáře nezíská zpět starší grant či nadřízeného z konfigurace.
- Stabilní identita karty se nepřepáruje pomocí dodaného `userId`. Personální záznam bez přihlašovacího účtu zůstává bez účtu. Žádné hromadné aktivace ani přiřazení rolí se neprovádějí.
- Přehled přímých podřízených obsahuje jen provozní údaje. Smlouvy, adresa, interní poznámky, pracovní historie a zdravotní podklady se nezpřístupní pouhou podřízeností. Totéž platí pro přímé adresy, AI souhrny a stažení z R2.
- Konkrétní zákaz editace nebo schvalování se vynucuje i při uploadu, mazání a přímém API požadavku. Zachované individuální zákazy se bez výslovného rozhodnutí nemažou.
- Neznámé, neaktivní a nepřihlašovací identity při tvorbě žádosti o nepřítomnost skončí chybou. Systém je nenahrazuje zadavatelem.
- SQL filtr oprávněných zaměstnanců se u nepřítomností aplikuje před limitem. Rozhodovací akce i seznam ke schválení používají stejné pravidlo a aktuálního nadřízeného. Souběžné rozhodnutí nemůže přepsat již uzavřenou žádost.

## Relace a hlavní stránka

Browser i MCP při každém požadavku čtou aktuální adresář. Výpadek autoritativního adresáře přístup zamkne; nemůže obnovit stará výchozí oprávnění. Browser dostává pouze hash rozsahu, zahrnující i vazby personálních karet bez účtu. Neobsahuje jejich seznam ani osobní údaje.

Minutová kontrola na otevřené stránce probíhá na pozadí. Při změně identity/role/oddělení/nadřízeného/rozsahu se aplikace zamkne, vyčistí citlivý stav a načte znovu. Pozdní odpovědi předchozí relace se odmítnou. Návrat ze skryté stránky, výpadek, expirace a odhlášení zůstávají chráněné.

HP nabízí jen dostupné cíle a přímý dashboard má vlastní kontrolu práva. Osobní přehled čerpá vlastní žádosti, skutečně oprávněná schválení a evidované termíny dokumentů/prohlídky. Nedostupný zdroj není zobrazen jako nula. Nejde o nový proces odesílání školení ani o dokončení importu Pinya z NAN-21.

## Ověření a CI

`npm run test:simple-access` spouští skutečné API handlery, izolované SQLite schéma a SQL, negativní kontroly dokumentů/R2, role, řidičské a personální rozsahy, schvalování, vlastní uživatelský adresář a životní cyklus relace. Fixture jsou syntetické, odchozí komunikace zablokovaná.

Workflow `.github/workflows/simple-access.yml` navazuje stávající zaměstnanecké, řidičské, nepřítomnostní a autentizační regrese, katalog MCP, lint, build, mobilní/desktopové průchody osmi rolí v Chromium a WebKit a skutečný mock přihlašovací proces PWA. Důkazy a snímky uchovává jako dočasný CI artefakt `nan-22-access-proof`. Produkční guard navíc vyžaduje regresní sadu přístupů před buildem/deployem.

Testy prohlížeče používají izolovaný statický build a syntetická API; test relace používá skutečné autentizační handlery s mock OTP na izolovaném HTTPS serveru. Neprokazují ověření fyzického iPhonu ani produkčních účtů.

## Nasazení, migrace a návrat

Nejsou potřeba migrace schématu, hromadná změna účtů ani infrastruktury. Změna pravidel po nasazení ovlivní skutečný přístup: Vedení ztratí testovací plný přístup a všechny neadministrátorské role správu přístupů; týmový rozsah se řídí nadřízeným. Proto musí produkční ověření zkontrolovat skutečné vazby nadřízených bez jejich hádání.

Před sloučením/nasazením ověřit aktuální main, přesný commit PR a úspěšné CI. Produkční cíl je Cloudflare Pages `kaiser-control-center-legacy`, doména `smart-odpady.ai`, větev `main`; nasazení patří do existujícího Git/guard postupu. Pobočkové preview nemá produkční D1/R2 bindings a není důkazem provozních rolí.

Po konkrétním schválení nasazení: ověřit commit/verzi, přihlášení Admina, read-only HP/API, nedostupnost správy přístupů pro neadministrátory a autorizované testovací role. Neprovádět povyšování skutečných účtů, zasílání zpráv ani vytváření obchodních žádostí jako test.

Návrat k poslednímu ověřenému nasazení vrátí také původní širší pravidla přístupu. Kódový rollback nevrací případné pozdější změny uživatelského adresáře. Před návratem proto ověřit aktuální produkční základ a dopad; nepřepisovat souběžné opravy jiných úkolů.
