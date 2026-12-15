# KAI-25 — Aktuality na hlavní stránce

Verze 0.1.945 navazuje na přístupová pravidla KAI-23 z PR #367, sloučeného
do main jako `a196a47f837a4e79297cb4fddac058aed26f5444`. KAI-22 zůstává vlastníkem úplnosti
personálních dat a jejich zdrojových vazeb. Tento modul čte současná data aplikace;
nespouští synchronizaci Pinya, nepovyšuje nepotvrzené absence na schválené a
nevytváří uživatelské účty.

## Rozhraní a zobrazení

`GET /api/home/employee-events` vrací serverové datum v `Europe/Prague`, čas
vygenerování, okamžik příští pražské půlnoci, revizi přístupů a kategorie
`namedays`, `vacations`, `anniversaries`. Jediným klientským parametrem je
`cursor`. Všechny odpovědi včetně chyb mají `Cache-Control: private, no-store`.

- Jmeniny používají přímo `functions/_lib/czech-namedays.js`. Porovnávají přesné
  normalizované křestní jméno; šest neosobních popisků kalendáře se vynechává.
- Dovolené mají známý typ `vacation`/`dovolena` a stav `approved`/`schvaleno`.
  Platný interval zahrnuje oba krajní dny. Jedna osoba se objeví jednou; délka
  nejednoznačných půldnů zůstane neurčená.
- Výročí vzniká pouze přesně v den nástupu po 5, 10, 15 nebo 20 letech.
  Nástup 29. února se bez dalšího rozhodnutí neposouvá na jiný den.
- Explicitně aktivní zaměstnání je nezávislé na zapnutém přihlášení. Budoucí
  nástup a ukončený nebo rozporný pracovní poměr nevytvářejí potvrzenou událost.
  Neúplná či chybná data nejsou nahrazena odhadem.

Kategorie rozlišují `ready`, `partial`, `unavailable`, `forbidden`.
`dataComplete` popisuje kvalitu načtených dat; `hasMore` popisuje stránkování.
`count` je počet potvrzených událostí dané stránky, nikoliv globální počet.
Frontend stránky deduplikuje a zachovává neúplnost z dřívějších stránek. Nulu
prezentuje jako úplnou jen po dokončení celého spolehlivého přehledu.

Na HP jsou Aktuality pod Mým přehledem. Desktop má tři sloupce, střední šířka
dva a mobil jeden. Každá karta nejprve zobrazí tři osoby; lze ji rozbalit a
samostatně načíst další stránku. Zobrazené osoby nemají neověřené odkazy na profil.

## Oprávnění a životní cyklus

| Role | Jmeniny a dovolené | Výročí |
| --- | --- | --- |
| admin, management, kancelar | Firemní rozsah dle centrálních oprávnění | Firemní rozsah |
| dispecer, garazmistr | Vlastní údaje a přímí podřízení | Jen vlastní údaje |
| ridic, pracovnik, readonly | Jen vlastní údaje | Jen vlastní údaje |

Vstup vyžaduje `absence:view`; alias `employees` i soukromé personální údaje
vyhodnocují existující centrální pomocné funkce. Propojené karty mají aktuálního
nadřízeného z adresáře uživatelů. Vazba karty a účtu se řeší stabilními ID;
kolize se vyřazují s neúplným výsledkem. Karta bez účtu musí mít doložený HR
původ. Její jmeniny a povolené výročí fungují, pokrytí dovolených zůstane neúplné.

`accessScopeVersion` obsahuje i mapování karet na účty. Změna vazby zneplatní
staré kurzory i stav ve frontendové paměti. Hash je stejný pro přihlášení,
`/api/me` a Aktuality; podklady adresáře se do veřejného DTO nepřidávají.

Frontend uchovává osobní přehled pouze v paměti aktivní relace. Při odhlášení,
změně identity, offline režimu a skrytí stránky odstraní osobní data a ruší
požadavky. Návrat čeká na existující session guard. Viditelná HP obnovuje přehled
po pěti minutách s drobným rozptylem, při návratu a po související změně dat.
Přechod dne používá serverové `nextRolloverAt`, včetně 23/25hodinových dnů.
Záměrné přerušení fetch není vyhodnoceno jako ztráta připojení celé aplikace.

## D1 a migrace

Endpoint používá pouze `DB_CORE`. Nad rámec existujícího ověření relace provádí
nejvýše dva business dotazy: stránku personálních karet a agregaci schválených
dovolených. První dotaz načte nejvýše 200 karet a jeden pomocný řádek pro další
stránku. Rozsah se aplikuje před limitem. Agregace vrátí nejvýše jednu řádku na
zaměstnance; mnoho žádostí jednoho člověka nezakryje jiného člověka. JSON seznamy
drží počet bind parametrů pod limitem 100. Žádné runtime DDL, zápisy událostí,
archivní dotazy, R2 ani externí kalendář.

Před budoucím povoleným spuštěním endpointu je potřeba aplikovat do DB_CORE
`migrations/modular/core/0012_employee_events_indexes.sql`. Obsahuje čtyři
idempotentní indexy pro identitu a nadřízeného karty, schválené intervaly a jejich
neplatné záznamy. Neplatné intervaly mají samostatný partial index, aby kontrola
kvality neprocházela celou platnou historii. Migrační číslo je nutné při sloučení
ověřit proti ostatním větvím.

Kalendářní validace v dotazu i indexu používá stejný výraz `CASE`: nejprve ověří
striktní ISO formát a rozsah, teprve poté volá `date()`. Historické hodnoty jako
`now` nebo `NOW` tak nezablokují migraci ani následné zápisy jako nedeterministické
datum. Regrese ověřuje migraci nad takovými řádky, její opakování i pozdější insert.

Ověření identity stále používá zděděný dotaz adresáře a přístupových vazeb;
limit 201 se týká nového business dotazu, nikoliv všech interních čtení relace.
Produkční D1 `rows_read` nového endpointu nebyly měřeny. Čtecí kontrola 15. 12.
2026 potvrdila shodu potřebných sloupců a nepřítomnost všech čtyř indexů v CORE.
Databáze měla 362 020 864 bytů. Současná kontrola cronů hlásila přetížení D1
bez určení databáze; další produkční SQL bylo pozastaveno. Indexy byly ověřeny
na izolovaném SQLite, nikoliv automaticky aplikovány do produkce. Existující
Pages preview nemá D1 bindingy a nenahrazuje integrační test databáze.

## Ověření a předání

- `npm run test:employee-events`: čistá logika, API nad SQLite, životní cyklus UI,
  query plan nad 6 003 kartami a 120 000 historickými absencemi.
- `npm run test:simple-access`, `npm run test:auth-session`,
  `npm run test:smart-connector`: zachování přístupů, relací a delegace katalogu.
- `npm run lint`, `npm run build`: syntaktické a sestavovací brány.
- `npm run test:employee-events:browser`: oddělené komponentové testy ve
  320/375/390/430/768/1024/1440 px, jen syntetické osoby a loopback provoz.
  Vyžadují již instalovaný Playwright; `BROWSER_ENGINE=chromium|webkit`
  vybírá prohlížeč. Volitelný `KAI25_PROOF_OUTPUT` ukládá důkazy včetně enginu
  a jeho verze. Existující CI spouští oba prohlížeče odděleně.
- `npm run test:employee-events:app-browser`: celé sestavené HP ve firemním,
  týmovém a vlastním rozsahu. Používá skutečný router, styly a session guard,
  syntetické API a blokuje nepovolené síťové požadavky. CI jej spouští také
  v Chromium i WebKit po sestavení aplikace.

Výsledky prohlížečových kontrol dokládá CI běh přesného headu PR a artefakt
`nan-22-access-proof`. Nedostupný runtime v pracovním sandboxu není úspěšný test.
Syntetické komponentové ani celostránkové kontroly neprokazují zobrazení
produkčních osobních dat ani chování fyzického iPhonu. Před produkčním nasazením
je potřeba ověřit aktuální stav D1, aplikovat schválenou migraci a provést readback.

Stávající build a dev server používají přesně připnutý zdrojový patch aplikace.
Společný patch nově nese finance i integraci Aktualit; velký `src/app.js` zůstává
na původním ověřeném základu. Materializovaný výsledek má stejný SHA-256 jako
původní schválená varianta s přímou změnou app.js:
`f710fe76aa7688c3b00f792e22d187e2b51523ca0744350a550cb22bf351d059`.
Guard stále ověřuje celý zdroj i cíl a nepovoluje fuzzy aplikaci. Regrese
kontroluje finance, Vistos, adresář i Aktuality ve výsledné aplikaci.

Styly Aktualit načítá samostatný link před hlavním stylesheetem, což zachovává
pořadí původního prvního importu. Build připojuje verzi ke všem routám a PWA test
ověřuje jejich pořadí, jediný odkaz i přesné emitované CSS. Velký původní
`src/styles.css` se tím nemění.

Vývoj a ověření probíhají v samostatné větvi nad main. Push větve spouští standardní
Pages preview a otevření PR spouští existující CI. Produkční nasazení probíhá
standardní Git integrací po sloučení; deployment guard se neobchází. Při návratu
aplikace na předchozí verzi mohou nové indexy zůstat, protože nemění obsah dat.
