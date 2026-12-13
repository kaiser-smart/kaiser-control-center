# Průběžné načítání změn zakázek z Vistosu

Po jednorázovém přednostním průchodu nesmí aktualizace současných zakázek skončit. Režim recent_refresh používá stejný nativní filtr Modified_From/Modified_To jako ověřený priority_backfill, povinně čte detail každé hlavičky a ověřuje Modified v pevně uloženém okně. Starý režim delta ani jeho neověřený výklad času se pro tuto instalaci nezapíná.

Aktivace v pravidlech ServiceList vyžaduje recentRefreshVerified=true, priorityFilterVerified=true, detailOnImport=true a detailVerified=true. recentRefreshFrom je výslovná počáteční dolní mez bez časové zóny. Pro aktuální instalaci se připravuje 2026-12-12T00:00:00; starší prosincové změny dál pokrývá již rozběhnutý priority_backfill od 1. prosince. Nový režim nepřepisuje jeho checkpoint ani pevné okno.

Modified nemá ověřenou časovou zónu. Filtr proto nepředstírá přesný převod UTC/SEČ: horní mez má rezervu 24 hodin a další průchod se překrývá o 48 hodin před potvrzeným referenčním bodem. Potvrzený bod je horní mez minus 24 hodin; neposouvá se do budoucí rezervy. Celé okno má nejvýše 90 dnů. Delší výpadek se dohání postupně od posledního potvrzeného bodu.

Neúspěšná nebo přerušená dávka zachová okno i offset. Referenční bod se posune až atomicky s poslední úspěšnou dávkou celého okna. Porovnání nevymaže záznamy, které nebyly v dalším měnícím se okně pozorovány. Změna otisku hlavičky nadále vyžaduje nové porovnání jejích položek.

Runner rozpracovaný nebo splatný recent_refresh vybírá před historií. Po úspěchu nechá alespoň 15 minut prostor priority_backfill a historii. Není to záruka 15minutové čerstvosti: nedokončené dávky, fronta položek, kapacita a sdílený limit mají přednost. Hranice fronty 80, instalační i entitní zámky, velikosti dávek a sdílený limit 60 požadavků/min se nemění.

Testy ověřují skutečnou SQLite persistenci okna, obnovu po 429, rollback při chybě zápisu, kontrolu Modified včetně výlučné horní meze, zachování watermarku, přechod roku a letního času, výběr režimu, firemní rozsah a backlog guard. Lokálně prošly 3 testy okna a všech 33 testů jobs-payments.

Rollback: vypnout pouze recentRefreshVerified. Jednorázové průchody i jejich checkpointy zůstanou zachované; původní data ve Vistosu se nemění.
