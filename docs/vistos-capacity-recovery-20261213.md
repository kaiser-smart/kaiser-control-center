# Vistos: kapacitní blokace a bezpečná obnova (13. 12. 2026)

## Příčina a provozní předpoklady

Incident tvoří opakované `vistos_target_capacity_exceeded` s nulovým
počtem zpracovaných řádků. Přesná velikost, schválené rezervy a současné počty
se vždy zjišťují živě přes read-only readiness a omezenou diagnostiku.
Minutový plánovač dosud vytvářel parent checkpointy a chybové běhy před kontrolou kapacity.

Starší opuštěná kopie není aktuální záloha. Její částečný manifest nesmí být
použit k pokračování po obnovených zápisech do sdíleného zdroje.
Aktuální počty nové migrace stanoví server z nového zmrazeného zdroje.

## Co mění oprava

- Scheduler nejprve živě ověří kapacitu. Při blokaci nevytváří ARCHIVE zámek,
  nezačne frontu rodičů, neposouvá checkpoint a nevolá Vistos. Přeskočí také
  následné načítání detailů a závěrečné doručení auditní fronty z ARCHIVE.
- Každý tick dál vrací `blocked` se skutečným důvodem. Stejná trvající chyba
  se v auditu opakuje nejvýše po 15 minutách; změna příčiny nebo nová blokace
  po úspěšném běhu se zaznamená okamžitě. Auditní nedostupnost neumožní import.
- Kapacita se měří při každém ticku. Patnáct minut je pouze odstup opakovaných
  logů, nikoli čekání na obnovení. První zdravý tick pokračuje z uloženého checkpointu.
- Přehledy vracejí omezené hlavní streamy, souhrny položek a stránkovanou
  diagnostiku. Log zobrazuje český stav a důvod, včetně skutečné kapacity.
- Žádný rozpočet, smlouva, oprávnění, konfigurace produkce ani obchodní záznam
  se tímto PR nemění. Schéma doplňuje pouze aditivní výkonnostní index historie běhů.

## Před nasazením

1. Ověřit konkrétní commit, GitHub CI, správný Cloudflare účet podle domény
   `smart-odpady.ai` a projekt `kaiser-control-center-legacy`.
2. Přes schválený migrační postup aplikovat pouze aditivní
   `migrations/modular/audit/20261213_vistos_sync_run_history.sql` na DB_AUDIT.
   Jeho vytvoření nevymaže historii. Ověřit existenci a plán omezeného čtení.
3. Nasadit změnu existujícím schváleným deployment postupem. CI používá syntetické
   SQLite databáze; preview s případnými produkčními bindings nepoužívat k mutujícím testům.
4. Readback: readiness s `view=capacity`, přehled propojení, poslední omezené běhy.
   Dokud je ARCHIVE plný, správným výsledkem je `blocked`; chybu nepřeznačovat za úspěch.
   Ověřit, že minutové tickování nevytváří nové parent checkpointy.

## Obnovení provozu bez zvýšení limitu

Použít stávající kopírovací a ověřovací protokol z
[Isolated Vistos archive](vistos-isolated-archive.md), s novou generací:

1. Zachovat starý částečný target i marker `abandoned` beze změny. Jeho obsah,
   kurzory a kontrolní součty jsou důkaz, nikoli aktuální záloha.
2. Připravit NOVOU prázdnou D1 jen pro Vistos, s novým fyzickým database ID.
   Po schválení infrastruktury použít target-only
   `migrations/vistos-archive/0001_isolated_vistos_archive.sql`.
   Ověřit všech devět tabulek, jejich schéma a nulové počty. Předem ověřit,
   že současný zdroj i migrační rezerva vyhovují pevnému 7 GB stropu targetu.
   Pokud nevyhovují, zastavit a navrhnout jinou architekturu; strop nezvyšovat.
3. Zvolit jiné `migrationId` než ID opuštěné migrace.
   Přesměrovat pouze binding `DB_VISTOS_ARCHIVE` na novou prázdnou databázi.
   Žádné UUID ani runtime přepínače se v tomto PR nepředvyplňují.
4. Nasadit `VISTOS_STORAGE_MODE=copying`, nové migration ID a všechny tři
   writer/runner přepínače vypnuté. Deaktivovat jen pravidlo `jobs-vistos-read`.
   Ověřit skutečnou konfiguraci a nepřítomnost aktivních source leases.
5. Spustit `start` stávajícího migračního API a respektovat 180 sekund
   serverového klidu. Kopírovat všech devět tabulek po omezených stránkách,
   každou další operaci s aktuální revizí. Při nejasném výsledku nejprve
   přečíst uložený stav; neopakovat mutaci s novým request ID.
6. Dokončit samostatný průchod `verify-page`: všechny sloupce, SHA-256 řetězce,
   přesné počty a stabilní zmrazený zdroj. Teprve poté `approve-cutover`.
   Server odmítne neprázdný target, ID odlišné od aktivního markeru a reset
   abandoned markeru. Nové odlišné migration ID na prázdném targetu zajistí
   tento schválený provozní postup; nový target sám staré ID nezná.
7. Nasadit `isolated` s novým ID a zpočátku vypnutým runnerem. Ověřit počty,
   seznamy, detaily, položky a kapacitní readiness na novém targetu.
   Reaktivovat pouze čtecí runner a pravidlo; finanční a execution writers zůstanou vypnuté.
8. Nezávisle potvrdit úspěšný reálný běh, postup původního checkpointu,
   žádný nárůst kapacitních chyb a správný commit/deployment.
   Označit provoz za obnovený až po tomto ověření.

Převod dat do R2 není v současném Vistos čtecím modelu podporován.
Stávající `database-archive-runner` pouze kopíruje dva typy historických
snapshotů z legacy a zdroj nemaže; sám tuto blokaci sdíleného ARCHIVE nevyřeší.

## Návrat a meze

Před první změnou v izolovaném targetu je původní sdílený zdroj zachovaný.
Po vzniku `writes_started_at` nelze přepnout zpět na zastaralou kopii:
je potřeba zvláštní ověřené zpětné srovnání. Při návratu kódu zachovat nový
binding `DB_VISTOS_ARCHIVE` a nové migration ID; nevracet celý starý wrangler ani
nepřipojovat abandoned target. Ochrana `writes_started_at` čte právě připojenou
databázi. Žádné databáze ani checkpointy nemazat.

CI pokrývá opakované i souběžné blokované tickování bez ARCHIVE mutací,
okamžité zotavení bez duplicit, selhání auditu, index posledního běhu,
omezené odpovědi a novou migraci nad změněným zdrojem při zachování abandoned historie.
Dokončený CI test neprokazuje produkční migraci ani obnovení synchronizace.
