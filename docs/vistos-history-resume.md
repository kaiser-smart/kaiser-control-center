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
