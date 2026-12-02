# Audit modulu Trasy svozu — 2. prosince 2026

## Výsledek

Modul se načítá, ale aktuálně jej nelze považovat za připravený pro ostré plánování svozu. Produkční snímek Vistosu pochází z **29. 7. 2026 8:59** (126 dní). Ruční příprava dnešního návrhu přijala tyto podklady a nabídla uložení, zatímco cloudová automatizace stejné zastaralé podklady správně odmítá.

Audit spojil přihlášenou kontrolu produkčních obrazovek, čtení konfigurace Cloudflare a auditních záznamů, kontrolu zdrojového kódu a lokální automatizované testy. V produkci se při auditu neukládaly návrhy, nepotvrzovaly trasy, neodesílaly zprávy ani neobnovoval import. Výsledky níže popisují stav před nasazením této opravy.

## Nálezy a opravy

| ID | Závažnost | Důkaz a dopad | Oprava a stav |
|---|---|---|---|
| CR-01 | P1 — blokuje provoz | Poslední Vistos snímek 29. 7.; worker `kaiser-module-automation-runner` má `D1_CAPACITY_BLOCK_BULK_WRITES=true`. Obnova končí před zápisem běhu. | Otevřené: kapacitní ochranu zachovat. Připravit kapacitní plán a omezenou obnovu dat, ověřit čerstvý úplný snímek a teprve poté provoz obnovit. |
| CR-02 | P1 — nesprávná trasa | Pro datum 2. 12. 2026 a vůz A ruční kontrola označila návrh za ověřený: 84 zařaditelných, 278 vyřazených. Tlačítko uložení bylo aktivní nad červencovým snímkem. | Opraveno v kódu: produkční uložení vyžaduje snímek nejvýše hodinu starý, v souladu se stávající automatizací. Kontrola se provádí znovu na serveru před zápisem. Zastaralý náhled zůstává čitelný pro diagnostiku; uložení je zakázané a zobrazí důvod. TEST data jsou oddělená a bez omezení stáří syntetické sady. |
| CR-03 | P2 — zavádějící stav | „Snapshot načten“ a „Další automatické načtení“ vypadají jako fungující obnova Vistosu. Ve skutečnosti prohlížeč znovu čte uložený snímek. Chybějící čas se navíc nahrazoval aktuálním časem prohlížeče. | Opraveno v kódu: upozornění na zastaralé/neověřené podklady, odpočet jasně označen jako kontrola uloženého snímku, chybějící čas se nevydává za aktuální zdrojová data. |
| CR-04 | P2 — slepé místo diagnostiky | Kapacitně blokovaná obnova se vrací před evidencí běhu a aktualizací pravidla. Pravidlo tak uvádí poslední běh 25. 7., přestože runner existuje. | Otevřené: přidat lehký záznam stavu blokace nezávislý na objemném importu; panel musí rozlišit „blokováno kapacitou“, „přeskočeno — stará data“ a skutečné chyby. Zápisy do plnící se auditní DB je nutné omezit. |
| CR-05 | P2 — neúspěšná automatizace | V Pravidlech jsou dvě aktivní automatizace. Příprava návrhů opakovaně končí `snapshot_stale`; běh v 18:30 končí obecným `collection_daily_route_preparation_failed`. | Otevřené: stáří řeší CR-01; u samostatného obecného selhání doplnit konkrétní bezpečný chybový kód a dohledat interní příčinu. Nelze doložit, že samotná obnova dat odstraní i tento odlišný typ chyby. |
| CR-06 | P2 — kvalita podkladů | Stanoviště: 186 celkem, 10 problematických. Zdroj: 362 položek, 526 nádob, 15 řádků ke kontrole. Chybí některé adresy, svozové dny či počátek platnosti položky; u části se liší adresy. | Otevřené: nejdříve čerstvý import, potom opravy ve Vistosu a nové párování. Červencové varování „platí až v budoucnu“ nelze použít jako důkaz dnešní chyby smlouvy. |
| CR-07 | P1 pro fyzickou navigaci | Zdrojový GPS přehled: 362 bodů, 0 fyzických GPS, 0 % připravenosti. Zdrojový řidičský pohled není přiřazená ostrá trasa. | Otevřené: získat/ověřit fyzické souřadnice stanovišť oprávněným postupem, potom ověřit mapu a navigaci na přiřazené testovací trase. Souřadnice nelze odhadnout a vydávat za fyzické měření. |
| CR-08 | P2 — nesprávné informace | Nastavení tvrdí, že automatické vytváření je vypnuté; Pravidla tvrdí, že neexistuje runner/cron. Přitom automatická příprava návrhů běží. | Částečně opraveno v kódu: rozlišena příprava návrhů od potvrzení dispečerem, text v Pravidlech popisuje existující runner. Další staré pilotní texty v interní správě a obecná tvrzení o GPS/offline vyžadují sjednocení podle skutečných provozních režimů. |
| CR-09 | P2 — historický návrh | Jako aktuální vybraná trasa se zobrazuje návrh na 30. 7., bez řidiče, 17 čekajících zastávek. | Otevřené: výslovně označit historické trasy a přidat filtr dne/archivu. Staré návrhy ručně posoudit a auditovaně uzavřít; hromadně nemažeme ani neměníme stav. Existující návrhy tato oprava automaticky neruší. |
| CR-10 | P3 — zobrazení | Interní správa zobrazuje hmotnost jako `37.94900000000001 t`; historický import má 918 řádků, z toho 258 spolehlivě namapovaných. | Otevřené: lokalizovat zaokrouhlení; historické nenamapované řádky řešit odděleně od aktuálního Vistos zdroje, bez vymýšlení vazeb. |

## Deset problematických stanovišť v kontrolovaném snímku

ARIREAL (2023-0226 SMAP), B+N Czech Republic Facility Services (2024-0197 SDPI), SOLETANCHE POLSKA (2025-0179 SDPI), KASUMEX (2025-0269 SPCE), VIENNA POINT (2025-0407 SPLI), HYDROCOM (2025-0470 SPCE), ŠMETR (2025-0613 SPLI), LIFOCOLOR (SM20261090), KL Czech Production (SM20261105), Milan Procházka (SM20261114). Jde o výsledek starého snímku; seznam po obnově zopakovat.

## Co fungovalo a meze ověření

- Přihlášené načtení sekcí Svozové trasy, Stanoviště, Hlášení, Pravidla, Nastavení a Interní správa.
- Ruční náhled návrhu a rozpad důvodů vyřazení. Produkční uložení nebylo provedeno.
- Hlášení: v kontrolovaném produkčním seznamu 0 záznamů; skutečný terénní průchod nebyl doložen. E-mail/SMS jsou vypnuté bez připraveného poskytovatele.
- Lokální testy pokrývají tvorbu/zmrazení trasy, přiřazení řidiče a oprávnění, přechody stavů, duplicity, izolaci TEST dat, incidenty, mapy, GPS testovací režim, offline frontu a další smlouvy modulu. Úspěch testů nenahrazuje měření fyzické GPS, provozní navigaci ani test na tabletu.
- Cílové zařízení podle provozní smlouvy je Blackview Active 7 LTE, 11 palců, přibližně 960 × 600 CSS bodů na šířku. Fyzický terénní test nebyl proveden.

## Doporučené pořadí dokončení

1. Nasadit serverovou a vizuální ochranu CR-02/03 a opravené texty CR-08. Zastaralé zdrojové návrhy nesmějí vznikat obcházením obrazovky přes API.
2. Vyřešit kapacitu a trvalý signál blokace CR-01/04: auditní DB má přibližně 3,09 GB, archivní DB 6,49 GB. Tyto velikosti samy o sobě neurčují bezpečný limit; před změnou ověřit limity účtu, tabulky, indexy, retenci a zálohu. Navrhnout omezenou obnovu/retenci či přesun objemného archivu do R2. Nevypínat ochranu naslepo a nesmazat data bez schváleného plánu.
3. Po obnově ověřit nový čas snímku, úplnost dat a jeden celý cyklus automatu; došetřit odlišný obecný error CR-05.
4. Zopakovat datovou kontrolu 10 stanovišť a 15 řádků, opravit doložené chyby ve zdroji.
5. V odděleném TEST režimu projít dispečer → přiřazený řidič → GPS → navigace → HOTOVO/problém/fotka → offline návrat → ukončení. Ověřit tablet a zákaz přístupu jiného řidiče.
6. Sjednotit historické trasy, pilotní texty a formátování CR-08/09/10. Teprve po přejímce označit celý modul za provozně připravený.

## Ověření připravené opravy

Celá sada `test:collection-routes` prošla včetně nových testů hranice jedné hodiny, neznámého času, času v budoucnu a serverového odmítnutí starého snímku bez zápisu tras a zastávek. Prošla kontrola syntaxe 894 JS/MJS souborů a sestavení 54 rout. Zátěžový test zachoval limit: 1 000 zastávek, 267 D1 operací. Kapacitní ochrana, databázové schéma, produkční pravidla a zdrojová data zůstala beze změn.
