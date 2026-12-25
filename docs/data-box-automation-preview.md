# KAI-18 • Náhled půlhodinových pravidel DS+

Tato změna se týká samostatného Workeru `kaiser-data-box-automation-runner`.
Neprovádí převod pravidel ani žádnou akci nad zprávou. Web, synchronizace ISDS, denní souhrn
a ruční akce mají samostatný životní cyklus.

## Co ověřuje časovač

1. Zkontroluje kanonický modul `data-box-plus` v registru oprávnění. V jednom čtení z
   `DB_CORE.module_rules` načte aktivní automatizace obou klíčů. Klíč `data-box` je pouze
   vstup čtení. Současný výskyt obou sad, překročení limitu 100 pravidel, jiný časovač,
   neznámá podmínka či neplatná akce zastaví náhled před vyhodnocením.
2. Projde maximálně 100 nejnovějších přijatých zpráv z `DB_MESSAGES.data_box_plus_messages`.
   Náhled vyjadřuje shody ve vzorku. Záznamy se mezi běhy mohou překrývat. Nejde o frontu
   nových zpráv, historické zpracování ani potvrzení úplnosti synchronizace.
3. Počítá shody a různé kombinace akce, zprávy a případného příjemce v rámci jednoho běhu.
   Jediný zápis probíhá do evidence běhů v `DB_AUDIT.module_automation_runner_runs` pod
   kanonickým klíčem. Obsah zpráv, účty a adresáty do této evidence nekopíruje.
   Stav `dry_run` znamená simulaci. `skipped` vyžaduje prázdnou sadu. Požadavek na
   ostrý režim skončí chybou. Ruční rozhraní se nepoužívá k testu časovače.

## Ověření a návrat

- Node 24, bez přístupu ke službám. Spusťte `node scripts/data-box-automation-preview.test.mjs`,
  `node scripts/data-box-automation-runner.test.mjs` a `node scripts/data-box-plus-operational-contract.test.mjs`.
  Test pracuje se třemi oddělenými databázemi SQLite v paměti.
- Před nasazením zvlášť schválit náhled. Zaznamenat dosavadní verzi, stav a vazby Workeru.
  Zkontrolovat stejné identifikátory databází jako u produkčního projektu, půlhodinový cron
  a režim `dry-run`. Nasazení Pages tento Worker neaktualizuje. Nepoužívat produkční data v testu.
- Po řízeném nasazení ověřit verzi Workeru a dva po sobě jdoucí přirozené běhy. U obou
  ověřit ID, časy, stav, počty pravidel, chyby a absenci změn pracovních zpráv a pravidel.
  Zkontrolovat odděleně chyby ISDS. Při rozporu zastavit převzetí a po schválení vrátit
  předchozí verzi samostatného Workeru včetně jeho konfigurace. Auditní záznamy zachovat.
- Další etapa vyžaduje schválené mapování podmínek, adresátů a schránek, ochranu proti
  opakování napříč běhy a doložené obnovení původních pravidel. Migrace, živé akce
  a jejich oprávnění nejsou součástí tohoto návrhu.
