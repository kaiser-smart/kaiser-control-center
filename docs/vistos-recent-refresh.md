# Průběžné načítání změn zakázek z Vistosu

Po jednorázovém přednostním průchodu nesmí aktualizace současných zakázek skončit. Režim recent_refresh používá stejný nativní filtr Modified_From/Modified_To jako ověřený priority_backfill, povinně čte detail každé hlavičky a ověřuje Modified v pevně uloženém okně. Starý režim delta ani jeho neověřený výklad času se pro tuto instalaci nezapíná.

Aktivace v pravidlech ServiceList vyžaduje recentRefreshVerified=true, priorityFilterVerified=true, detailOnImport=true a detailVerified=true. recentRefreshFrom je výslovná počáteční dolní mez bez časové zóny. Pro aktuální instalaci bylo 13. 12. 2026 aktivováno 2026-12-12T00:00:00; starší prosincové změny dál pokrývá již rozběhnutý priority_backfill od 1. prosince. Nový režim nepřepisuje jeho checkpoint ani pevné okno.

Modified nemá ověřenou časovou zónu. Filtr proto nepředstírá přesný převod UTC/SEČ: horní mez má rezervu 24 hodin a další průchod se překrývá o 48 hodin před potvrzeným referenčním bodem. Potvrzený bod je horní mez minus 24 hodin; neposouvá se do budoucí rezervy. Celé okno má nejvýše 90 dnů. Delší výpadek se dohání postupně od posledního potvrzeného bodu.

Neúspěšná nebo přerušená dávka zachová okno i offset. Referenční bod se posune až atomicky s poslední úspěšnou dávkou celého okna. Porovnání nevymaže záznamy, které nebyly v dalším měnícím se okně pozorovány. Změna otisku hlavičky nadále vyžaduje nové porovnání jejích položek.

Runner rozpracovaný nebo splatný recent_refresh vybírá jako první hlavičkovou dávku. Po úspěchu nechá alespoň 15 minut prostor priority_backfill a historii. Za níže uvedených podmínek může historie dostat jednu další dávku i během recent průchodu. Není to záruka 15minutové čerstvosti: nedokončené dávky, fronta položek, kapacita a sdílený limit mají přednost. Hranice fronty 80, instalační i entitní zámky, velikosti dávek a sdílený limit 60 požadavků/min se nemění.

Testy ověřují skutečnou SQLite persistenci okna, obnovu po 429, rollback při chybě zápisu, kontrolu Modified včetně výlučné horní meze, zachování watermarku, přechod roku a letního času, výběr režimu, firemní rozsah a backlog guard. Lokálně prošly 3 testy okna a všech 33 testů jobs-payments.

Rollback: vypnout pouze recentRefreshVerified. Jednorázové průchody i jejich checkpointy zůstanou zachované; původní data ve Vistosu se nemění.

## Přihlášení v jednom běhu

Dříve se každý rodič a každá hlavičková dávka samostatně přihlašovaly. Verze 0.1.926 drží jednu čtecí relaci pouze v paměti jednoho běhu fronty a sdílí ji mezi jeho dávkami. Klíč odděluje instalaci, adresu API i uživatele. Relace se neukládá do databáze, nevytváří globální cache a po skončení nebo zablokování běhu se zahodí. Zamítnuté přihlášení se v cache neuchová; obnova cookie zůstává na stávajícím ověřeném Execute klientu.

Sdílený limit se dál účtuje na každý skutečně odeslaný požadavek. Úspora vzniká vynecháním zbytečných opakovaných přihlášení, nikoli změnou limitu, zámků nebo kapacitního guardu. Ruční operace mimo frontu mají původní samostatné přihlášení.

Lokálně prošlo 41 testů: 34 integračních, 4 pro životní cyklus a oddělení relací a 3 pro opakovaná časová okna. Testy potvrzují jedno přihlášení pro více dávek, sdílení obnovených cookies, izolaci instalace/adresy/uživatele, neopakování zamítnuté relace a vyčištění cache při úspěchu i omezení zdroje.

## Přechodná chyba načtení uložených zakázek

Při souběžné produkční kontrole čtyř detailů se objevily dva obecné vistos_storage_unavailable / HTTP 503; následná jednotlivá čtení stejných Id prošla. Verze 0.1.927 při této obecné chybě jednou zopakuje pouze GET seznamu, detailu nebo historie po 150 ms. Opakování znovu ověří přihlášení i aktuální firemní rozsah. Známé chyby oprávnění a podmínek propojení se neobcházejí, zápisy ani přenosy se neopakují, trvalá chyba zůstane viditelná.

Jde o omezené zotavení z přechodné chyby čtení; původní příčina obecného selhání nebyla doložená. Není dovoleno vydávat tuto změnu za potvrzení opravy všech příčin HTTP 503.


## Historie během opakovaných recent_refresh — KAI-3

Rozpracovaný recent_refresh zůstává první hlavičkovou dávkou. Pokud existuje nedokončený historický checkpoint a ověřené čtení položek podle rodiče, fronta může vyhradit jednu ze stávajících nejvýše 12 dávek historii. Nejprve provede položky v původním pořadí; historie smí začít až po nich a pouze při zachování rezervy 10 sekund před původním deadlinem. Při limitu jedné nebo dvou dávek se další historie nepřidává.

Rezervace vyžaduje, aby počáteční počet čekajících rodičů plus maximální velikost nedávné detailové stránky (20) zůstal pod hranicí 80. Jde o konzervativní horní odhad i při změně všech hlaviček stránky. Uvolněné položky se pro tento odhad neodečítají; není nutný další průchod rozsáhlým spojením checkpointů. Blízko hranice běží původní zpracování položek bez dodatečné historické stránky.

Vyčerpaný sdílený API rozpočet, časový nebo kapacitní stop a připojení k již běžící položkové dávce ukončí běh před rezervovanou historií. Nemění se minutový plán, rozpočet 60 skutečných požadavků, omezení detailů, kapacitní ochrana ani zámky. Nový historický checkpoint se kvůli rezervaci nezakládá. Není zaručená vyšší rychlost při nedostatku rozpočtu nebo času.

Ochrany stránkování recent_refresh zůstávají povinné: změna počtu nebo posunutá kotva neznamená povolení pokračovat s neověřeným offsetem. Obnovuje se nová generace v původním pevném okně; watermark se posune pouze po úplném porovnání.

Produkční diagnostický vzorek 15. 12. 2026, 09:33–10:44 SEČ, obsahoval 59 běhů ServiceList z nejvýše 600 posledních záznamů: 50 recent_refresh, z toho 11 chyb vistos_page_count_changed, a 9 historických dávek se 164 načtenými pozicemi. Po úspěšném recent porovnání v 10:26 SEČ následovalo období postupu historie. Generace proto samy o sobě nejsou počtem chyb. Kód této chyby pokrývá změněný počet i posunutou kotvu; samotné uložené běhy je nerozlišují. Čtení metadat zpracovalo 275 řádků a nic nezapsalo.

Ověření změny běží v GitHub Actions, včetně skutečné SQLite persistence během změny počtu výsledků: historie navazuje třikrát, recent odmítne neplatný offset, zachová okno i watermark a obnoví generaci. Další případy ověřují backlog, firemní rozsah, celkový počet dávek, stop kódy, deadline, uvolnění zámku a vyčištění relace. Schválení Radimem, nasazení a následné sledování skutečných plánovaných běhů jsou samostatné dosud nesplněné kroky.
