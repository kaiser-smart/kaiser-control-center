# KAI-35: průběžná kontrola starších oprav ORWII

## Co kontrola dělá

Po úspěšném běžném hodinovém importu znovu přečte nejvýše jeden starší den
ORWII a porovná jej s uloženými zdrojovými výdeji. Porovnává ID, okamžik,
produkt, množství, ceny, stav počítadla, zdrojovou SPZ/vozidlové ID/čip a
samostatné zdrojové osobní ID, čip a jméno. Lidská potvrzení se nepovažují za
součást zdrojových dat.

**Kontrola nezapisuje do výdejů v ARCHIVE ani do identit v CORE.** Rozdíl
označí jako `changed` a ponechá k vědomému posouzení. Nevytváří druhé
transakce, neodvozuje historické osoby z aktuálních jmen a sama neaplikuje
opravu původního zdroje. Případná oprava konkrétních výdejů je samostatná akce.

## Priorita, rozsah a frekvence

Hlavní cron zůstává `17 * * * *`. Historická kontrola běží pouze po dokončení
recent importu a ověřuje jeho uložený `completed` záznam v AUDIT. Tento recent
musí pokrýt dnešní UTC datum. Při dohánění historie, chybě recent importu,
pětiminutovém recovery nebo nedostatku času se nový krok nespustí.

Jedno kontrolované okno je jeden UTC den, podle dosavadního kontraktu ORWII
importu. Vždy leží **před počátkem právě ověřeného recent okna**. To se liší
od provozního českého dne v uživatelském přehledu; kontrolní stav výslovně
vrací `timeZone: UTC`.

Po úspěšně provedeném porovnání, ať shodném nebo rozdílném, se checkpoint
posune o jeden den. Po dosažení hranice recent okna začíná další cyklus od
schváleného počátečního dne. Výpadek nebo neúplné čtení checkpoint neposouvá.
Při zdravém hodinovém provozu se tedy prověří nejvýše 24 starších dnů za den;
celá historie se neposuzuje při každé hodinové invokaci.

Pevné limity jednoho kroku:

- nejvýše 30 sekund na zdroj, současně zbývající čas dvouminutového runneru;
- 8 sekund na jednotlivý zdrojový request včetně čtení jeho těla;
- 12 dotazů na výdeje plus přihlášení a seznam stanic;
- 2 MiB jedné odpovědi a 8 MiB všech odpovědí dohromady;
- nejvýše 2 000 zdrojových a uložených řádků daného dne.

Čtečka zachovává kontrolu HTTP/JSON kontraktu, stanic, časového filtru,
duplicitních ID a případného dělení neúplné zdrojové odpovědi. Překročení
limitu je chyba k řešení, nikoli neúplný úspěch. Vrácená chyba nemá
`sourceCount: 0`; její počty jsou `null`.

## Trvalý stav a obnovení

Aditivní AUDIT migrace
`migrations/modular/audit/20261215_orwii_history_review.sql` vytváří dvě tabulky:

- `fleet_orwii_history_review_state`: zdrojový účet, schválený počátek, další
  den, cyklus, revize a pětiminutový pronájem běhu;
- `fleet_orwii_history_review_runs`: vazba na konkrétní recent běh, kontrolovaný
  den, výsledek, počty rozdílů a dva SHA-256 otisky.

Výsledky neobsahují osobní jména, čipy, SPZ ani původní zdrojové řádky.
Kontrolní hodnoty vznikají pouze v paměti. Worker loguje jen stav, den a
počty. Existující `fleet_orwii_fuel_sync_runs` se pro historické výsledky
nepoužívá; stáří a poslední skutečný úspěch recent importu zůstávají oddělené.

Převzetí okna i dokončení výsledku jsou atomické AUDIT batche s revizní
ochranou a následným readbackem. Ztracená odpověď po COMMIT se ověřuje podle
uloženého běhu. Stejný recent běh nesmí vytvořit druhou historickou kontrolu.
Po pádu se po expiraci pronájmu zopakuje stejný den, předchozí nedokončený
záznam se označí `abandoned`. Pozdní výsledek původního vlastníka nesmí
přepsat novější checkpoint.

Zdroj ORWII a databáze nemají společnou atomickou transakci. Shoda dokládá
výsledek konkrétního přečtení, nikoli neexistenci budoucích zdrojových oprav.
Proto se historie průběžně vrací do dalších cyklů.

## Čtecí provozní stav

`GET /api/fleet/orwii-fuel/status` vrací samostatné `historyReview` pod
dosavadním serverovým oprávněním `fleet:view`. Obsahuje poslední výsledek,
stáří poslední dokončené kontroly, další den, číslo cyklu a počet již
dokončených cyklů. Vrací také počet aktuálně rozdílných oken a prvních deset
takových dní s bezpečnými souhrny.

Pozdější chyba stejného dne dřívější zjištěný rozdíl nesmaže. Rozdíl přestane
být aktuální až po následném úspěšném porovnání se shodou. Expirovaný dosud
nedokončený pronájem se zobrazuje jako `stalled`, chybějící migrace jako
`unavailable`. Stav recent importu tím není nahrazován.

## Aktivace po schválení vydání

Výchozí stav je vypnutý. Tento commit nezapíná cron navíc ani nemění
produkční konfiguraci. Před aktivací:

1. Ověřit a aplikovat novou migraci do skutečného `DB_AUDIT` cílového Workeru.
2. Potvrdit stabilní `ORWII_IDENTITY_ACCOUNT_ID` a příslušnost uložené historie
   k tomuto zákaznickému účtu; stejný scope musí mít Pages i Worker.
3. Doložit přesný první den historie jako `ORWII_HISTORY_REVIEW_FROM` ve
   formátu `YYYY-MM-DD`. Počátek se nevymýšlí z dnešního počtu výdejů.
4. Teprve schváleným rolloutem nastavit `ORWII_HISTORY_REVIEW_MODE=enabled`
   spolu s týmž počátkem v konfiguraci Workeru a Pages pro shodný stav API.
5. Ověřit skutečnou recent invokaci a následný historický receipt, shodu
   checkpointu/readbacku a zobrazený stav. Syntetické testy tento krok
   nenahrazují.

Změna počátečního dne pod již existujícím checkpointem se výslovně zablokuje;
nepřepisuje automaticky prohledaný rozsah. Změna účtu vyžaduje samostatné
ověření zdrojového rozsahu. Vypnutí kontrol ponechá dosavadní audit i
checkpoint, aby se dalo bezpečně navázat. Rollback kódu je nemaže.

## Izolované ověření

`node --test scripts/orwii-history-review.test.mjs` používá skutečný SQLite
pro atomiku a syntetické HTTP odpovědi. Ověřuje detekci změn množství/osoby,
zmizelé a nové zdrojové ID, cyklický návrat, bezpečné opakování, zdrojové
limity, selhání checkpointu, ztracené commit odpovědi, souběh a expiraci
vlastníka i prioritu recent importu. Žádné skutečné zdrojové údaje ani hesla
nejsou součástí fixtures nebo logů.
