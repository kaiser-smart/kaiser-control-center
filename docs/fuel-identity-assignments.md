# KAI-35: časově platné identity tankování

Nové vazby jsou samostatná evidence v CORE. Zdrojové ORWII/CCS transakce se při
potvrzení, uzavření ani odvolání vazby nepřepisují. Současné přiřazení ve starých
řádcích ORWII je historický výsledek starého matcheru, nikoli nově potvrzená
totožnost. Přehled proto musí rozlišit tento uložený stav, současný návrh a
výsledek potvrzených časových vazeb.

## Konfigurace a migrace

- Připravena je aditivní CORE migrace
  `migrations/modular/core/0012_fleet_fuel_identity_assignments.sql`.
  Vytváří evidence vazeb, revizí, auditních událostí a transakčních kontrol.
  Nemění existující zdrojové transakce, staré aliasy ani členy rolí.
- CCS používá existující netajné `CCS_ACCOUNT_ID`.
- ORWII vyžaduje netajné `ORWII_IDENTITY_ACCOUNT_ID`: potvrzený stabilní
  identifikátor zákaznického účtu zdroje, jehož historii obsahuje ARCHIVE.
  Není to heslo ani nový přístup. Nesmí se odvozovat ze jména řidiče, SPZ nebo
  aktuálního přihlašovacího jména. Před nastavením je třeba potvrdit příslušnost
  dosavadní historie tomuto účtu; změna zdrojového účtu vyžaduje samostatnou
  migraci rozsahu, nikoli přepsání této hodnoty pod již existujícími daty.
- Chybějící schéma nebo tento identifikátor nezastaví existující ORWII import.
  Nové potvrzování a ověřené párování vrátí konkrétní nepřipravený stav.
- Výsledek bez potvrzené vazby zůstává neurčený. Dnešní registr a zdrojové
  jméno jsou pouze návrh k ověření.

Migrace a nasazení nejsou touto implementací provedeny. Návrat k předchozímu
kódu nevyžaduje mazat nové tabulky; jejich historii a podklady je třeba zachovat.

## Stabilní cíle a zdrojové identifikátory

Vozidlo má kanonické ID z hlavního registru Vistos (`vistos-<Id>`). TCars/GPS
není podmínka a stroj nemusí mít SPZ. Výběr osob používá stabilní ID
`employee_cards`, včetně bývalých zaměstnanců; přihlašovací účet s rolí řidiče
není personální identita.

Výběr vozidel používá samostatné minimální čtení Vistos `Vehicle`, bez filtru
aktivního stavu a bez 200řádkového limitu provozního náhledu Vozového parku.
Načítá stránky po 250 v pořadí podle `Id`, včetně vyřazených a archivovaných
vozidel. Každá stránka musí doložit shodný celkový počet dostupných záznamů;
chybějící či opakované ID, předčasně prázdná stránka nebo změna počtu zneplatní
celý výběr. Hranice 5 000 vozidel se hlásí jako omezení, nikdy jako úplný
zkrácený seznam. Neúplný výběr neblokuje samostatně dostupnou evidenci osob.
Příznak `complete` dokládá dokončené stránkování podle zdrojem hlášeného počtu,
nikoli atomický snímek externího registru (`snapshotAtomic:false`).

Čtení nevolá TCars a jeho nedostupnost neblokuje potvrzení. `hasTcars:null`
znamená, že přítomnost GPS nebyla zjišťována; není to tvrzení, že vozidlo GPS
nemá. Ze současné SPZ se nevytváří propojení s historickou TCars identitou.

| Zdrojový identifikátor | Cíl |
| --- | --- |
| `orwii_vehicle_id` | Vozidlo |
| `orwii_fuel_chip` | Vozidlo |
| `orwii_driver_id` | Osoba |
| `orwii_driver_chip` | Osoba |
| `ccs_card` | Vozidlo |

CCS karta neidentifikuje skutečného řidiče. Všechny klíče jsou textové;
19místná CCS karta zachovává počáteční nuly. ORWII ID se nemění, u čipů se
sjednotí velikost písmen a formátovací oddělovače. Koncové číslice SPZ se
nikdy neodřezávají. Neukládá se automatické spojení TCars/Vistos podle dnešní
SPZ; staré duplicitní identity zůstávají k doloženému posouzení.

## Pravidla potvrzení

Každá vazba obsahuje účet a zdroj, identifikátor, cíl, platnost od–do,
odkaz/popis konkrétního podkladu, autora a čas potvrzení. Interval je `[od, do)`.
Předchozí přidělení proto končí přesně v okamžiku, kdy začíná nové.

Překrývající se výlučná přidělení téhož klíče blokuje přímo SQLite/D1 trigger.
Samotná předběžná kontrola v JavaScriptu není ochranou proti souběhu. Cíl,
počátek a původní podklad rozhodnutí jsou neměnné. Ukončení intervalu nebo
odvolání rozhodnutí vyžaduje novou revizi a nový auditní podklad. Historie se
nemaže; opravené přidělení vzniká jako nové rozhodnutí.

Vozidlo a osoba se vyhodnocují nezávisle. Rozpor dvou silných ORWII signálů
blokuje vozidlové přiřazení, aniž by zrušil platnou osobní vazbu. U denní či
minutové přesnosti musí jedno doložené přidělení pokrýt celé možné časové
okno. Převod čipu během neurčeného dne zůstává k ověření.

## Náhled, souběh a bezpečné opakování

`previewFuelIdentityAssignment` ukáže počet a množství dotčených zdrojových
výdejů po produktu/jednotce, existující konfliktní intervaly a přesný návrh.
Vyčíslí také výdeje, u nichž by nový návrh odporoval jinému doloženému silnému
identifikátoru, a jejich uložení zablokuje. Ukončení či odvolání chybné vazby
zůstává možné i při zbývajícím rozporu, aby jej šlo postupně opravit.
Vazby a jejich revize se načítají jedním read-only batchem v D1 session
`first-primary`. Zdrojové podklady se rovněž čtou z primární databáze.
ORWII náhled načítá stránky po 500 řádcích s kontrolou archivní revize;
vyžaduje proto `20261215_orwii_read_revision.sql`. CCS náhled používá jeden
omezený snímek minimálních polí a nepřenáší celý původní JSON řádku.

`loadFuelIdentityProposals` vytváří praktickou frontu skupin ORWII podle
vozidlového nebo osobního ID, případně čipu. Nabízí současné kandidáty podle
přesné normalizované SPZ nebo všech částí jména, množství po produktu a
pozorovaný časový rozsah. Zdroj čte po 500 řádcích, nejvýše 20 000, skupiny
vrací po nejvýše 100. Vyžaduje také archivní migraci
`20261215_orwii_read_revision.sql`; změna zdrojové nebo CORE revize během
skenu náhled zneplatní. Odstraní jen případy vyřešené potvrzenými časovými
vazbami. Staré automatické přiřazení není důvodem položku z fronty odstranit.
Pozorovaná první/poslední transakce se nikdy automaticky nevydává za potvrzenou
platnost. Chybějící vozidlová identita zůstává srozumitelným samostatným stavem,
i když je osoba známá.

Potvrzení musí přinést `previewToken`, `expectedScopeVersion` a stálé
`requestId`. Změněné zdrojové podklady nebo revize vyžadují nový náhled.
Ukončení/odvolání vyžaduje také přesnou `expectedVersion` řádku.
Atomický CORE batch ověří revizi, uloží rozhodnutí a audit a posune revizi.
Při souběhu vše vrátí zpět. Opakování stejného požadavku čte uložený doklad;
stejné ID s jiným rozhodnutím se odmítne. Tak lze bezpečně zotavit i ztracenou
odpověď po dokončeném zápisu.

`previewToken` je kontrolní otisk serverem znovu načteného návrhu a podkladů,
nikoli přihlašovací či kryptograficky podepsaný autorizační token. Autorizace
se ověřuje samostatně na serveru. Nové osobní detaily a potvrzování zatím
vyžadují současné oprávnění `*:*`; užší politika rolí je samostatné rozhodnutí.

CORE a ARCHIVE nemají společnou atomickou transakci. Náhled je výslovně
časový snímek (`crossDatabaseAtomicSnapshot:false`), nikoli slib, že se při
potvrzení zastaví příjem nových výdejů. Potvrzování zdrojové řádky nepřepisuje;
nový výdej se vyhodnotí vůči téže potvrzené platnosti. Náhled má limit 20 000
zdrojových řádků a při překročení požaduje kratší interval.

## ORWII a zachování potvrzené práce

Normalizace nyní samostatně vrací `personExternalId`, `personChipId` a
`personName`. Dochovaný původní JSON se používá při čtení historie, takže není
nutné přepisovat staré zdrojové řádky ani vytvářet druhou kopii osobních dat.
Jméno samo nic nepotvrzuje; nepřesné numerické ID se nepoužije k automatickému
párování.

Legacy matcher nyní vrací také kandidáty bez TCars, ale bez historického
podkladu je nepromění v potvrzené vazby. Import i opakované přepočítání
zachovávají existující výslovné ruční/časové rozhodnutí a nikdy z takového
jediného výdeje nevytvoří neomezený alias pro celou minulost.

## Ověření a zbývající provozní podklady

`node --test scripts/fleet-fuel-identities.test.mjs` ověřuje dvě oddělené
identity, přechod držitele, nejednoznačný den, účet, zachování nul a source
dat, SQL ochranu překryvu, souběh revizí, změnu náhledu, idempotenci, ztracenou
odpověď, audit odvolání a kompletní opakovaný import ORWII. Používá pouze
syntetické SQLite databáze a syntetickou ORWII odpověď.

`node --test scripts/fuel-identity-vehicle-directory.test.mjs` ověřuje skutečnou
cestu čtečky Vistos se syntetickými HTTP odpověďmi: více než 200 vozidel,
vyřazené vozidlo i stroj bez SPZ, kratší zdrojové stránky, přesný limit 5 000,
odmítnutí neúplné evidence a zachování velkého zdrojového ID. Testy rozhodnutí
rovněž používají tuto cestu; již ji neobcházejí předem hotovým testovacím
seznamem z provozního modulu.

Pro živé použití stále chybí potvrzené konkrétní podklady k historickým čipům,
vozidlům a osobám. Tento kód je nevymýšlí a nepotvrzuje aktuálního držitele
zpětně. CCS navíc vyžaduje zdrojové přístupy a ověření časového pásma/jednotek;
jednotlivá technicky úspěšná cron invokace nenahrazuje kompletní měsíční import.
