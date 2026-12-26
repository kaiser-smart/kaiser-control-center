# Provozní kontrola AUDIT

Samostatný Worker kaiser-database-capacity-runner měří kapacitu každých 15 minut. Soupis indexů pořídí jednou denně v 03:15 UTC. Nečte kompletní datové sloupce při pravidelném měření. Dřívější návrh #360 je zde doplněn o provozní limity, ověřený archiv a testy v SQLite bez závislosti na chybějícím npm lockfile.

Pro AUDIT používá pevný limit importu zakázek z CORE. Monitor zobrazí varování od 80 %, kritický stav od 90 % a zvláštní událost při 95 %. Při vyčerpání rezervy 1 MB ukáže blokaci. Chybějící nebo dynamický plán hlásí jako neověřený. Skutečné povolení každé dávky zůstává v původní kontrole Vistosu. Úrovně se ukládají do database_capacity_snapshots, událost vistos_audit_capacity nejvýše jednou za úroveň, limit a UTC den. Neodesílají se zprávy mimo aplikaci.

## Archiv a obnova

Pouze soukromý R2_ARCHIVE. Každých 15 minut zkopíruje data starší 90 dnů z pěti povolených tabulek. Maximálně šest stránek historických detailů měření a jednu stránku z každého dalšího zdroje, vždy do 500 řádků a 900 000 bajtů vstupních polí. První mladší záznam v pořadí rowid pozastaví další řádky tohoto zdroje. Chybné datum nebo příliš velký první řádek vyžaduje kontrolu. Nikdy se nepřeskakuje. Uchovávejte pořadí rowid, při přestavbě tabulek nebo obnově D1 nejprve zastavte kopírování a ověřte posloupnost. Jde o časovou kopii, nikoli náhradu Time Travel.

Záznam archive_runs se source_domain audit a stavem completed obsahuje v id úplný klíč kopie audit-copy/v1/<tabulka>/<počátek>-<konec>-<sha256>.json. První mez je otevřená, druhá uzavřená. Zkontrolujte po stažení SHA-256 nezměněných bajtů proti oběma sloupcům, počet rows proti selected_rows i transferred_rows a návaznost intervalů. Při obnově nejprve načtěte do izolované databáze podle verze schématu. Vynechte pomocné seq a archiveDate. Zkontrolujte ID a vazby snapshot_id. Nikdy nepřepisujte novější provozní data.

Nasazení po testech a sloučení do main. Verze Workeru musí odpovídat commitu, zachovat stávající bindings, kompatibilitu i cron. Pages používají samostatný Git deploy guard. Pro návrat přesměrujte Worker na předchozí ověřenou verzi. Kopie i zdroje se zachovají. Změna neodstraňuje data ani neaktivuje promazávání. První mazání vyžaduje samostatný retenční krok podle D1_MODULAR_ARCHITECTURE.md.

## Zkouška obnovy v izolované SQLite

Spusťte z kořene repozitáře `node scripts/database-audit-archive.test.mjs` v Node.js 24.
Test používá pouze syntetické řádky, stávající funkci pro vytvoření archivu a prázdnou databázi v paměti.
Pokrývá všech pět tabulek včetně dvou navazujících stránek. Ověřuje také odmítnutí chybějících,
poškozených a duplicitních stránek, neúplného rozsahu a chybějícího nadřazeného měření.

Funkce `verifyAuditRestore` v `scripts/database-audit-restore.mjs` přijímá tři vstupy v jednom objektu.

- `ranges` určuje pro každou zkoušenou tabulku očekávané meze rowid ve tvaru `[after, end]`.
  První mez je otevřená, poslední uzavřená. Určete je nezávisle na dodaných objektech.
  U detailů kapacity zahrňte i všechna odpovídající měření.
- `receipts` obsahuje příslušné dokončené záznamy `archive_runs` domény `audit`.
- `readObject(key)` vrací původní bajty daného objektu jako `Uint8Array`, případně přes Promise.
  Pro zkoušku ostrého vzorku používejte jen schválený přístup ke čtení v izolovaném prostředí.
  Data, klíče a přístupové údaje nepatří do repozitáře ani do výstupů CI.

Funkce zkontroluje SHA-256, oba počty, intervaly a schéma. Vloží řádky do prázdné SQLite,
porovná všechna obnovená pole a ověří vazby i integritu databáze. Vrátí pouze počty stránek a řádků.
Databázi vždy uzavře. Během zkoušky drží vybraný rozsah v paměti, proto volte omezený vzorek.
Výsledek platí jen pro zadané rozsahy. Sám o sobě nepovoluje mazání, změnu retence ani zápis do D1.
