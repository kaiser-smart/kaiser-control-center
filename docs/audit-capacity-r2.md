# Provozní kontrola AUDIT

Samostatný Worker kaiser-database-capacity-runner měří kapacitu každých 15 minut. Soupis indexů pořídí jednou denně v 03:15 UTC. Nečte kompletní datové sloupce při pravidelném měření. Dřívější návrh #360 je zde doplněn o provozní limity, ověřený archiv a testy v SQLite bez závislosti na chybějícím npm lockfile.

Pro AUDIT používá pevný limit importu zakázek z CORE. Monitor zobrazí varování od 80 %, kritický stav od 90 % a zvláštní událost při 95 %. Při vyčerpání rezervy 1 MB ukáže blokaci. Chybějící nebo dynamický plán hlásí jako neověřený. Skutečné povolení každé dávky zůstává v původní kontrole Vistosu. Úrovně se ukládají do database_capacity_snapshots, událost vistos_audit_capacity nejvýše jednou za úroveň, limit a UTC den. Neodesílají se zprávy mimo aplikaci.

## Archiv a obnova

Pouze soukromý R2_ARCHIVE. Každých 15 minut zkopíruje data starší 90 dnů z pěti povolených tabulek. Maximálně šest stránek historických detailů měření a jednu stránku z každého dalšího zdroje, vždy do 500 řádků a 900 000 bajtů vstupních polí. První mladší záznam v pořadí rowid pozastaví další řádky tohoto zdroje. Chybné datum nebo příliš velký první řádek vyžaduje kontrolu. Nikdy se nepřeskakuje. Uchovávejte pořadí rowid, při přestavbě tabulek nebo obnově D1 nejprve zastavte kopírování a ověřte posloupnost. Jde o časovou kopii, nikoli náhradu Time Travel.

Záznam archive_runs se source_domain audit a stavem completed obsahuje v id úplný klíč kopie audit-copy/v1/<tabulka>/<počátek>-<konec>-<sha256>.json. První mez je otevřená, druhá uzavřená. Zkontrolujte po stažení SHA-256 nezměněných bajtů proti oběma sloupcům, počet rows proti selected_rows i transferred_rows a návaznost intervalů. Při obnově nejprve načtěte do izolované databáze podle verze schématu. Vynechte pomocné seq a archiveDate. Zkontrolujte ID a vazby snapshot_id. Nikdy nepřepisujte novější provozní data.

Nasazení po testech a sloučení do main. Verze Workeru musí odpovídat commitu, zachovat stávající bindings, kompatibilitu i cron. Pages používají samostatný Git deploy guard. Pro návrat přesměrujte Worker na předchozí ověřenou verzi. Kopie i zdroje se zachovají. Změna neodstraňuje data ani neaktivuje promazávání. První mazání vyžaduje samostatný retenční krok podle D1_MODULAR_ARCHITECTURE.md.
