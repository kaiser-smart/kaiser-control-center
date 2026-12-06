# Kapacitní plán archivu Svozových tras

## Rozhodnutí

Oddělit svozové importy a zdrojové soubory do vlastní D1 databáze `SMART_ODPADY_COLLECTION_ARCHIVE` s vazbou `DB_COLLECTION_ARCHIVE`. Pojistka obnovy si ponechá strop **7 000 000 000 B** a bude měřit fyzický cíl zápisu společně s Core a Audit. Zdrojový sdílený archiv zůstane po kopii dostupný pro návrat před zahájením zápisů do cíle. Vybraná varianta odblokuje svozovou obnovu nezávisle na tom, kolik celkové zátěže sdíleného archivu připadá na jiné moduly.

Tento dokument je návrh ke schválení. Změny vazeb, migrace, zkouška kopie a produkční přepnutí patří do samostatné implementace. Oprava nedokončeného dne v této větvi pracuje s existujícími databázemi a využívá již zavedenou tabulku kontrol souběhu `collection_route_mutation_guards`.

## Kapacitní rozpočet

| Ukazatel | Hodnota |
| --- | ---: |
| Sdílený archiv při auditu 6. 12. 2026 | 7 314 165 760 B |
| Pojistka svozové obnovy | 7 000 000 000 B |
| Úbytek nutný, aby sama prošla kontrola nezměněného snímku | více než 315 165 760 B včetně rezervy 1 MB |
| Největší rezerva pro změněný snímek při stávajícím limitu 32 MiB | 201 326 592 B |
| Maximální velikost vyhrazeného cíle při přepnutí | 4 000 000 000 B |
| Podmínka předpokládaného růstu vyhrazeného cíle | nejvýše 90 000 000 B za den při zkoušce a podle projekce provozní zátěže |
| Prostor do pojistky při startu na 4 GB a maximální rezervě | přibližně 2,80 GB, tedy 31 dnů při růstu 90 MB za den |

Historický údaj 377,38 MB za 24 hodin platí pro celý sdílený archiv. Vlastní růst svozových dat je potřeba změřit. S tímto historickým růstem by tentýž prostor vydržel jen přibližně 7,4 dne. Platformní limit placené D1 je 10 GB na fyzickou databázi. Původní databáze `smart-odpady` byla při auditu prakticky plná a do tohoto přepnutí se nezapojuje. [Limity Cloudflare D1](https://developers.cloudflare.com/d1/platform/limits/)

Ve vyhrazeném cíli nastavit varování od **5,5 GB** a kritický stav od **6,5 GB** nebo při projekci méně než tří dnů do hranice **7 GB mínus potřebná rezerva**. Monitoring má zobrazovat fyzickou velikost, klouzavou rychlost růstu, velikost plánované dávky, aktuální rezervu, zbývající čas a stáří zdrojového ověření. Sdílený archiv sledovat souběžně. Kopie do vyhrazené D1 sama fyzickou velikost sdíleného archivu nesníží.

## Co přesunout a kde změnit směrování

- Jako jednu skupinu zkopírovat `collection_import_batches`, `collection_import_rows`, `collection_route_source_batches`, `collection_route_source_files`, `collection_route_source_rows` a `collection_route_vistos_matches` včetně indexů. První dvojice nese VISTOS a ruční importy. Další čtveřice podporuje uložené Excelové trasy a párování. Zachovat hodnoty všech primárních klíčů, časů, příznaků stavu, metadat a referencí.
- Zajistit společné směrování pro `collection-routes-store.js`, `collection-route-sources-store.js` a `collection-route-driver-events-store.js`. Zahrnout čtení denních návrhů, importní detail, menu zdrojových tras, náhledy, VISTOS párování a starší řidičské běhy. Samostatnou vazbu přidat do Pages a plánovacího Workeru. Stejnou fyzickou databázi musí používat interní Pages obnovovač i Worker při čtení snímku. Přidat samostatnou metriku do Workeru kapacity.
- Denní trasy, zastávky, živá stanoviště a odvozené nálezy se dál obsluhují přes CORE. Auditní události a režim TEST mají vlastní stávající vazby. Ověřit tabulky odkazující na ID importních dávek nebo řádků i mezi databázemi. Vrstva přístupu má vybrat cílovou databázi podle schváleného režimu a při nesouladu vazeb zastavit zapisující operaci.
- Použít stávající způsob přepnutí analogický s izolovaným archivem VISTOS Jobs, kde stav kopírování pozastavuje všechny zapisující cesty a ověřený manifest povoluje aktivaci jediného cíle. Databáze VISTOS Jobs je samostatný cíl s jinou funkční odpovědností. [Stávající postup izolace VISTOS archivu](vistos-isolated-archive.md)

## Ověření velikosti a přepnutí

1. **Inventura.** V okně schváleném správcem vzít kontrolní bod zdroje, velikost z D1 metadat a inventuru tabulek a indexů. Na izolované SQLite kopii použít `dbstat` nebo stejně přesné měření stránek. Pro všech šest tabulek ověřit počty a byte-size obsahu, indexy měřit zvlášť. Vyčíslit přírůstky za posledních 24 hodin a sedm dnů, podíl neúspěšných dávek, počet referencí aktivních tras a počet historických odkazů. Export může blokovat požadavky databáze, proto produkční export plánovat jako samostatnou schvalovanou operaci. [Import a export D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/) · [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
2. **Předprodukce.** Na samostatném cíli aplikovat schéma a indexy přesunuté skupiny, zkontrolovat je proti zdroji a provést kopii v pořadí klíčů. Začít dávkami do 1 000 řádků a samostatnými JSON parametry do 2 000 000 B po serializaci. Jedna transakce cíle uloží řádky i kurzor. Po přerušení navázat od posledního potvrzeného kurzoru. Zkouška s přerušením po uložení dávky musí dát shodný výsledek po opakování. Velké importy dělit podle dokumentovaných limitů. [Limity D1](https://developers.cloudflare.com/d1/platform/limits/) · [Import a export D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
3. **Kontrolní brána.** Porovnat přesný počet a SHA-256 serializovaných řádků v pořadí primárního klíče, nejnovější úplnou dávku a vazby z CORE. Existující ruční importy, dávky pro plánování a odkazované historické trasy musí zůstat dohledatelné přes původní ID. Změřit fyzickou velikost se všemi indexy. Simulovat maximální povolenou změnu, opakování stejného obsahu a nejméně 24 hodin reprezentativní zátěže. Pokračovat při cíli do 4 GB a doloženém kapacitním rozpočtu. Pokud celá historie limit překročí, nejprve zprovoznit níže uvedenou archivaci historických dávek a testovat obě vrstvy společně.
4. **Schválené okno.** Zastavit zápis do přesouvaných tabulek ze všech cest, včetně ručních importů a párování, a pozastavit automatickou obnovu i přípravu. Zkontrolovat doběhnutí rozpracovaných operací. Z poslední zkoušené kopie doplnit změny jen podle ověřené evidence mutací. Bez takové evidence použít konečnou kopii po zastavení zápisů. Znovu ověřit manifest, součty a vazby. Přepnout Pages i Worker při zastavených zapisovatelích. Ověřit čtení administrátora, čtení pro řidiče a kapacitní preflight. Potom povolit jednu kontrolovanou obnovu a čtením ověřit úplný snímek i nový `sourceVerifiedAt`. Denní plánování povolit až po přejímce jeho opravy a ověření konzistence na stejném snímku.
5. **Návrat.** Před prvním zápisem do nové DB vrátit Pages a Worker na předchozí verzi a zdrojové vazby při pozastavených zapisovatelích. Po prvním zápisu je nový cíl autoritativní. Případný návrat dat vyžaduje zastavit zapisovatele, posoudit chybějící kapacitu na původním cíli, přenést a ověřit změny a zajistit nově vzniklé vazby v CORE. Do té doby lze vrátit kompatibilní kód při zachování nového cíle a pozastavených zapisovatelích. Původní sdílený archiv ponechat jako ověřenou kopii do samostatného rozhodnutí o retenci. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## Retence a kapacita sdíleného archivu

Pro svozový cíl navrhuji držet v D1 dávky z posledních **30 dnů**, poslední úplnou dávku a všechny dávky odkazované rozpracovaným nebo provozním svozem. U uzavřených starších dávek ukládat data do existujícího R2 archivu podle ID dávky a kontrolního součtu. V D1 ponechat manifest s typem dávky, klíčem objektu, počtem řádků, stavem a SHA-256. Čtení podle historického ID musí umět otevřít ověřený objekt, filtrovat podle původních údajů a zachovat exportní chování. Dobu uchování v R2 potvrdit s vlastníkem dat. Odstranění zdrojové kopie podmínit samostatným schválením, ověřením R2 obsahu a zkouškou obnovy.

Současný archivátor kopíruje staré řádky z databáze legacy do R2 a provádí kontrolu. Datové řádky v D1 nemaže a nikdy neověřuje kopii přímým porovnáním s novým svozovým cílem. Pro dlouhodobé udržení limitu připravit výslovný režim archivace přesunutých dávek s ověřenými manifesty. Fyzickou úsporu měřit po znovuvyužití stránek. Pokud se prostor nepodaří dlouhodobě využívat a růst zůstane nad limitem, postavit další D1 generaci s omezeným aktivním obsahem a ověřenými historickými odkazy. [Stávající archivátor](../workers/database-archive-runner.js)

U sdíleného archivu má správce po oddělení zvážit zjištěného hlavního původce dalšího růstu. Kapacita sdíleného cíle se uvolní po schváleném přesunu a odstranění redundantních dat nebo řízeném přepnutí zbylých tabulek do menší prověřené kopie. Cílem této větve je připravený postup pro samostatné rozhodnutí a oprava plánovače. Kapacitní opatření je připravené k realizaci, jeho velikostní podmínky se ověří v kopii.
