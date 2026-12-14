# NAN-14: omezení zátěže párovacího pilotu

## Doložený problém

Párovací pilot opakovaně končí `D1 DB is overloaded. Too many resources consumed within a 10 second window.`. Kontrola 13. 12. 2026 doložila také neúspěšný běh v 16:15 UTC. Nasazený Pages základ byl `a987dfe32d91ddfdecec8bf9c5dc50860b4e0f27` / verze 0.1.927.

Omezené čtecí agregace pro 7.–13. 12. ukázaly 3 767 jízd celkem, z toho 485 pilotních, 637 zastávek a 15 pilotních tras. V tomto snímku nebyly dokončené trasy ani zastávky. Dotazy nad těmito malými projekcemi trvaly jednotky milisekund; samotný objem pilotu neodůvodňuje změnu datového modelu.

V širším desetiminutovém okně dva analytické GPS dotazy přečetly dohromady 833 974 řádků. Živý Worker i zdrojový kód spouštěly párování bezprostředně po analytice. Soupeření o krátké zdrojové okno je podložená hypotéza; konkrétní odmítnutý SQL dotaz nebyl v D1 Insights dohledatelný. Před nasazením ani před provozním ověřením nelze tvrdit, že je příčina definitivně odstraněna.

## Rozsah opravy

- Zachovaný interval 15 minut, původní časový bucket a celé sedmidenní období. Samostatný Worker po úspěšné analytice vyčká 12 sekund před párováním; při chybě analytiky párování nespustí.
- Flotila se načítá až při skutečně potřebném vytvoření chybějících aliasů. Stabilní jednoznačné aliasy nepotřebují opakovaný import celé flotily, přiřazení a profilů.
- Nejprve se čte stránkovaná projekce identit jízd. Plné jízdy se potom čtou pouze pro relevantní klíče, nejvýše po 200 řádcích, přes stabilní kurzor `(started_at, id)`. Každá stránka je zpracovaná; limit nikdy neznamená oříznutí období.
- U zastávek se čtou pouze používané sloupce hotových zastávek. Zachová se počet hotových zastávek na dosud aktivních trasách i pořadí zastávek při stejném čase dokončení.
- Zápisové dávky jsou postupné, nejvýše 20 příkazů. Neúspěch kterékoliv dávky nevytvoří úspěšný běh. Další plánovaný bucket může bezpečně zopakovat odvozený výpočet přes UPSERT.
- Strukturovaný log obsahuje fázi chyby, délky jednotlivých kroků a počty. Neloguje polohy, registrační značky, obsah zastávek ani přístupové údaje.

## Zachované hranice a známé limity

CORE nadále obsahuje identity a trasy, ARCHIVE jízdy a alokace a AUDIT historii běhů. Oprava nepřidává SQL spojení přes různé databáze, migraci, změnu bindings, secrets nebo oprávnění. Vnější systémy se nemění a `dashboardActivationAllowed` zůstává `false`.

`pairing_run_id` určuje členství výsledku v posledním úspěšném náhledu. Proto se tento údaj nadále aktualizuje u všech pilotních jízd. Samotné přeskočení nezměněných alokací by způsobilo neúplný náhled. Plný obsahový delta model by vyžadoval samostatně navrženou publikaci snapshotů.

Kurzor v této opravě platí pro aktuální běh, není trvalým checkpointem pro pokračování po zániku procesu. Přerušení se hlásí jako chyba a další pravidelný běh zopakuje celé omezené období. Nová automatická obnova osiřelých běhů, meziběhová lease, hromadné uzavření starých `running` záznamů a nekonečné retry nejsou součástí tohoto hotfixu. Jejich bezpečný návrh navazuje na NAN-16/NAN-19. Oprava sama neodstraňuje zdrojovou zátěž GPS analytiky.

Dosavadní alokace používají jediný řádek na jízdu. Pokud po předchozím úspěchu část dalšího běhu zapíše nové členství a následná dávka selže, předchozí náhled může dočasně obsahovat méně řádků; API poslední běh označí jako chybný/stale. Zachování úplného posledního dobrého snapshotu při takovém selhání vyžaduje samostatnou atomickou publikaci. Tento hotfix takovou garanci netvrdí. LIMIT omezuje počet vrácených řádků, nikoli automaticky počet prohledaných řádků D1.

## Testy

```bash
npm run test:vehicle-tracking
node scripts/fleet-trip-job-pairing-bounds.test.mjs
node scripts/vehicle-tracking-pairing-schedule.test.mjs
npm run lint
npm run build
git diff --check
```

Regresní sada používá syntetická data a SQLite v paměti. Pokrývá 485 jízd, všech sedm dní, shodné časy na hranici stránky, více než 200 identit i zastávek, různé značky stejného klíče, nejednoznačné aliasy, plný opakovaný náhled, chybu uprostřed dávky a následný úspěšný přepočet. Worker test ověřuje pořadí analytika → 12s odstup → párování a negativní větve bez skutečného volání sítě.

## Nasazení a provozní ověření

1. Převzít konkrétní ověřený PR/commit. Znovu zkontrolovat změny v `main` a projektový deployment guard.
2. Publikovat Pages `kaiser-control-center-legacy` pouze existujícím chráněným postupem (`npm run deploy:pages:production`, případně jeho ověřená cloudová Git integrace).
3. Samostatně nasadit **tentýž ověřený commit** Workeru `kaiser-vehicle-tracking-history-runner` s `wrangler.vehicle-tracking-history-runner.toml`. Zachovat stávající cron, APP_BASE_URL a secret. Samotné nasazení Pages neaktualizuje tento Worker ani nezapne odstup.
4. Zpětně ověřit commit/verzi Pages a živou verzi Workeru. Přirozené nové běhy ověřovat přes chráněný `GET /api/fleet/trip-job-pairing/preview` a omezenou historii AUDIT. Nespouštět hromadný ruční přepočet jako test.
5. Zkontrolovat nejméně čtyři následující patnáctiminutové běhy, jejich celá období a počty, chyby i novou telemetrii. Další den ověřit návrat problému. Každý skutečně dokončený krok doplnit do NAN-14 a provozní Page.

Pokud se přetížení vrátí, rozhodnout podle nové fáze chyby a D1 Insights. Snížení přenášených dat nebo zelené izolované testy nejsou důkazem odstraněného produkčního přetížení.

## Návrat změny

Vrátit Pages i samostatný Worker na poslední ověřené verze přes jejich stávající schválené postupy. Databázové schéma se nemění, uložené alokace zůstávají kompatibilní. Návrat kódu není odstranění dat ani uzavření nedokončených běhů.
