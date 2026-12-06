# Migrace svozového archivu do samostatné D1

## Součásti změny

- Cílové schéma je v `migrations/collection-archive/0001_isolated_collection_archive.sql`. Obsahuje šest svozových tabulek, jejich indexy a evidenci migrace. Schéma se aplikuje pouze na nový prázdný cíl.
- `scripts/migrate-collection-archive.mjs` kopíruje z pevně určeného zdroje, ověřuje každou tabulku nezávislým čtením a zkontroluje odkazy z Core. Zdroj i Core se používají pouze pro čtení. Každá dávka patří do jedné cílové transakce s kontrolou revize. Při přerušení se opakuje příkaz se stejným ID migrace. Pokračuje od potvrzeného kurzoru. Souběžné zápisy stejné revize se odmítnou.
- Kód porovnává schéma a indexy, přesné počty a obsah všech šesti tabulek. Manifest eviduje počet a řetězený SHA-256 pro každou tabulku. Po kontrole cizích klíčů v cíli vznikne fáze `verified`. Teprve nulový počet chybějících odkazů z Core povolí fázi `ready`. Kontrolují se zdroje denních tras a zastávek, starších řidičských běhů, stanovišť, služeb, nádob a nálezů.
- Provozní směrování se vybírá přes `COLLECTION_ARCHIVE_MODE`, `COLLECTION_ARCHIVE_MIGRATION_ID` a `DB_COLLECTION_ARCHIVE`. Výchozí režim `shared` funguje s dosavadní konfigurací. `copying` čte původní archiv a odmítá změny přesunovaných tabulek. `isolated` čte a zapisuje pouze do ověřeného cíle. Přepnutí se týká pouze svozových úložišť. Archivace jiných modulů, provozní CORE a auditní tabulky zůstávají na svých vazbách. Pojistka obnovy si ponechává strop 7 GB a v novém režimu měří fyzický svozový cíl. Kapacitní monitoring sleduje cíl zvlášť, pokud má `DB_COLLECTION_ARCHIVE` a `COLLECTION_ARCHIVE_DATABASE_ID`.

## Zkouška na izolovaném zdroji

1. Připravit oddělené a výslovně schválené databáze zdroje, prázdného cíle a referenční kopie Core. Zdroj musí být při kopírování a ověřování stabilní. Před začátkem uložit identifikátor schválené kopie a pořídit její kontrolní bod. Migraci nejprve provést mimo produkci.
2. Na prázdný izolovaný cíl podle návodu Cloudflare aplikovat soubor cílového schématu. Vyžadovat název `SMART_ODPADY_COLLECTION_ARCHIVE` nebo `smart-odpady-collection-archive`, případně s rozlišujícím příponovým označením. Samostatně ověřit účet, fyzická UUID a vazby všech účastníků.
3. Použít `CLOUDFLARE_ACCOUNT_ID`, omezený `COLLECTION_ARCHIVE_READ_TOKEN` pro čtení a samostatný `COLLECTION_ARCHIVE_TARGET_TOKEN` pro zápis. Nastavit přesný `COLLECTION_ARCHIVE_TARGET_NAME`. Hodnoty tokenů patří do spravovaného prostředí. Spustit migraci s výslovně určenými odlišnými databázemi.

   ```bash
   node scripts/migrate-collection-archive.mjs SOURCE_D1_UUID TARGET_D1_UUID CORE_D1_UUID MIGRATION_ID 100
   ```

4. Pro stav `copying` nebo `verifying` pokračovat stejným příkazem. Pro `ready` uložit výstup s manifestem, počty, velikostí a kontrolami referencí. Pokud vyprší spojení během zápisu, další běh načte potvrzenou revizi před opakováním. Při neshodě ověřit stabilitu zdroje a přístup izolovaných zapisovatelů. Poškozený cíl zůstává uzavřený, dokud nevznikne úplná ověřená kopie.
5. Změřit samostatně fyzickou velikost po kopii, přírůstek stejného snímku, přírůstek změněné dávky a dlouhodobější růst během reprezentativní zátěže. Migrace dodržuje vstupní cílový strop 4 GB se zápisovou rezervou. Porovnat skutečně měřený přírůstek s provozním rozpočtem 90 MB denně. Před přepnutím vyřešit případnou potřebu R2 retence a samostatnou provozní kapacitu sdíleného archivu. [Kapacitní plán](COLLECTION_ROUTES_ARCHIVE_CAPACITY_PLAN.md)

Lokální reprodukce používá Miniflare a čtyři samostatné databáze. Je-li Miniflare dostupný v závislostech, spustit `node scripts/collection-archive-migration.test.mjs`. Pro samostatnou instalaci nastavit `COLLECTION_ARCHIVE_MINIFLARE_PATH` na absolutní cestu k jejímu vstupnímu modulu. Test používá výhradně místní D1 a syntetická data. Ověřeno s Miniflare 5.20260926.0-alpha a Node 24.

## Přepnutí a návrat po budoucím schválení

**Před přepnutím.** Aplikovat připravený kód a vyhrazenou vazbu shodně na Pages, plánovací Worker a Worker kapacity podle jejich stávajícího způsobu nasazování. Nastavit období `copying` a pozastavit všechny vnější zapisovatele do přesouvaných dat a plánovanou přípravu. Zkontrolovat vyprázdnění rozpracovaných operací, včetně ručních importů. Z původního zdroje teprve poté ověřit konečnou kopii. Před startem zapisovatelů přepnout Pages i Worker na stejné ověřené ID a v režimu `isolated` porovnat čtení poslední úplné dávky, historických odkazů a Excel tras.

**Před prvním zápisem.** Při zastavených zapisovatelích vrátit obě služby na `shared` a při návratu ponechat cílovou vazbu a její ID. Přes stav aplikace, uložené dávky a Core zkontrolovat shodu. Z důvodu souběhu musí při změně režimu doběhnout dřívější požadavky.

**Po prvním zápisu.** Cílová databáze je autoritativní. Kód zablokuje návrat do starého archivu, pokud je stále připojena původní cílová vazba se záznamem o prvním zápisu. Při návratu kódu použít pouze kompatibilní verzi, která dál pracuje s novým cílem. Při obnově dat odstavit zapisovatele, založit čerstvý dedikovaný náhradní cíl, provést stejnou migraci z autoritativního archivu a ověřit i nové dávky a Core odkazy. Teprve pak přepnout na ověřenou náhradní instanci v režimu `isolated`. Tento postup zachovává nově vzniklé svozy. Původní sdílený archiv má vlastní retenční rozhodnutí a kapacitní dohled.

[Cloudflare D1 transakční dávky](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [D1 limity](https://developers.cloudflare.com/d1/platform/limits/) · [Opakování dotazů D1](https://developers.cloudflare.com/d1/best-practices/retry-queries/)
