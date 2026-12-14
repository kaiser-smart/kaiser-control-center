# Historický import zakázek — pokračování bez opakovaného zahazování stránky

## Princip

Po přihlášení se velikost stránky s detaily omezí podle zbývajícího sdíleného minutového rozpočtu. Jedno místo se ponechá pro seznam a u rozpracované historie další pro případnou kontrolu posledního ID při růstu zdroje. Každý skutečný požadavek nadále prochází původním atomickým limitem. Výpočet velikosti žádná místa nerezervuje ani nerozšiřuje oprávnění. Souběžný klient může stále způsobit bezpečné přerušení stránky.

Dokončená kratší stránka uloží data, seen ID a offset stejnou atomickou dávkou. Pád před potvrzením nemění offset ani uložené řádky. Další běh pokračuje z posledního potvrzeného místa. Unikátní klíče a kontrola pořadí brání duplicitám. Při změně počtu se dále ověřuje anchor, pokles počtu či posun anchoru zahájí nové kontrolní kolo bez mazání zdrojové historie.

Při výslovně nedokončeném initial_backfill se hotové staré hlavičky s nezměněným fingerprintem pouze kvůli stáří denně neobnovují. Nehotové a změněné sady si zachovávají prioritu a stáří fronty, běžná denní obnova aktuálně plánovaných zakázek pokračuje. Po dokončení historie se dosavadní politika obnovy vrátí.

## Beze změny

Sdílený limit, délka běhu, maximální počet dávek, firemní rozsah, zdrojový kontrakt, kapacitní preflight i kontroly před potvrzením zůstávají platné. Checkpointy se neresetují a žádný zámek se ručně neuvolňuje.

## Ověření

Sada scripts/vistos-history-resume.test.mjs zahrnuje dosavadní integrační testy a nové regresní scénáře:
- rozpočet, přechod minutového okna a chybějící koordinace;
- krátká stránka před vyčerpáním, pokračování od uloženého offsetu a opakované volání hotového streamu;
- pád při potvrzení checkpointu: bez vynechání, duplicit a zdvojených obchodních událostí;
- odložení pouze rutinní historické obnovy během importu, zachování aktuálních, změněných i rozpracovaných sad.

Dokončení importu se neodvozuje ze zelené kapacitní kontroly ani z jediné hotové stránky. Vyžaduje uzavřené historické checkpointy, srovnání zdrojových počtů a úplnosti položek a vysvětlení rozdílů.

## Starší položky mimo poslední porovnání

Archiv záměrně nemaže dříve pozorované záznamy, které další průchod už neviděl. Jejich hrubý počet proto může být vyšší než počet aktuálně potvrzených položek. V kontrolním snímku 13. 12. 2026 bylo 46 takových položek u 25 zakázek. Živý audit rodiče 183010 potvrdil pouze aktivní položku 570504; archiv u tohoto rodiče uchovává dvě položky.

Detail zakázky používá členství v poslední dokončené generaci vistos_sync_seen, jen pokud sedí fingerprint rodiče, offset, očekávaný počet a počet seen ID. Starší položky zůstávají uchované, ale nezvyšují počet ani stránkování aktuální sady. Rozhraní jejich počet výslovně označuje jako starší záznamy mimo poslední dokončené porovnání. Při neúplném průchodu, změně rodiče nebo chybějícím důkazu zůstává dostupná sada označená jako neúplná. Počet, řádky i kontrolní metadata se čtou v jediné D1 dávce.

Toto vysvětlení rozdílu nesmí být zaměněno za důkaz dokončení zbývající historie.

## Ověření pozice po přerušení

Každá pokračující stránka zakázek nebo položek znovu přečte ID těsně před uloženým offsetem. Nesoulad anchoru nebo počtu mezi čteními zastaví stránku bez změny uložených dat. Příští běh zahájí nové kontrolní kolo. Tím se odhalí i smazání a přidání, které zachová celkový počet a posune stránkování. Rozpočet předem ponechá místo na tuto kontrolu. Test ověřuje stejné počty se změnou ID, zachování checkpointu při odhalení posunu a následnou úplnou sadu v nové generaci bez duplicit.

## Omezený souběh detailů

Automatický jobs run s jednou sdílenou přihlašovací relací smí načítat nejvýše dva detaily současně. Výsledky se zpracovávají v původním pořadí. Identita, pořadí a rodičovský rozsah celé seznamové stránky se ověří ještě před prvním čtením detailu. Přímá volání a účetní entity zachovávají sekvenční čtení.

Při chybě zdrojového čtení se další čtení nespouštějí. Při chybě validace či zpracování se musí všechna již zahájená čtení dokončit před uvolněním entity lease. Žádné dílčí záznamy ani offset se při selhání nepotvrdí. Každý skutečný požadavek stále prochází původním atomickým limitem 60/min; prefetch nepřiděluje další kapacitu ani nezvyšuje počet dávek nebo dobu běhu.

Regresní scénáře ověřují maximální souběh dva, pořadí, vyprázdnění rozpracovaných čtení při obou druzích chyb, nespouštění třetího čtení po chybě, sekvenční přímou cestu, zachování rozpočtu a úplnou rollback atomitu.
