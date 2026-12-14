# Vistos: sjednocení vzhledu a ovládání

## Rozsah

Prezentační úprava komponenty Vistos a jejích vlastních stylů. Výchozí srovnání: společné rozhraní `ui-system-v2`, Vozový park, Pohledávky a zákaznický adresář. Nemění se API, zdrojové adaptéry, synchronizační běhy, oprávnění ani globální ikony a navigace aplikace.

## Zjištěné rozdíly

- Vistos měl vlastní jednolitou zelenou hlavičku s bílými texty; ostatní běžné moduly používají neutrální povrchy, grafitové nadpisy a samostatnou ikonu.
- Vlastní odstín zelené, poloměry a bílé karty nenavazovaly na sdílené tokeny. Následná posuvná lišta skryla část oblastí; podle skutečné uživatelské zpětné vazby ji nahrazuje zalamovaný grid se všemi přímými odkazy.
- Stav připojení, počet uložených záznamů, úplnost a stáří představují odlišné informace. Čekání na napojení nemá vypadat jako doložený výpadek.
- Překreslení při obnově přehledu odstraňovalo fokus. Odkazy v grafickém seznamu měly přepsanou sémantiku odkazů a mobilní tabulkové hlavičky používaly `display:none`.
- Dřívější prohlížečový test načítal pouze vlastní CSS komponenty. Nemohl zachytit rozdíly způsobené skutečným pořadím sdílených stylů.

## Vizuální rozhodnutí

| Oblast | Řešení |
| --- | --- |
| Barvy | Tokeny `--ui-v2-*`: stránka `#e0e5e8`, povrch `#f0f2f3`, text `#11191d`, vedlejší text `#5e686d`, linka `#c8d1d5`, akcent `#75bd25`. |
| Hlavička | Neutrální jemný gradient, sdílený panelový stín a poloměr 24 px; hlavní ikona, jasné tlačítko obnovy a samostatný čas načtení přehledu. |
| Rozestupy | Základní mezery 16/24 px, desktopové karty 20–24 px; mobilní panely 16 px. |
| Navigace | Všechny oblasti jsou současně v zalamovaném gridu; na mobilu ve dvou sloupcích. Plné názvy se zalamují. Žádné vodorovné skrývání ani mobilní dropdown. |
| KPI | Čtyři karty: oblasti, připojení, archivní záznamy, chyby a blokace. Čekající nepřipojené oblasti mají vlastní počet; blokace může zahrnovat omezení přístupu. |
| Grafy | U každé oblasti je uveden skutečný zvolený zdroj. Archiv, stávající evidence a živé čtení mají legendu. Neověřený počet nevytváří nulový sloupec. Překrývající se zdroje se nesčítají. |
| Seznamy | Jednotné filtry, sekundární tlačítka a tabulky; mobilní záznamové karty se zachovanými hlavičkami pro asistivní technologie. |
| Stavy | Částečnost, stáří a nutná kontrola částek zůstávají viditelné jako textové štítky. Připojení neznamená úplný import. |

## Ikony

Nové ikony se připojují pouze přes pevnou mapu pěti slotů `vistos`, `areas`, `connected`, `archive`, `attention`. Zamýšlené lokální cesty jsou `public/icons/vistos/<slot>.svg`.

Dokud schválené a zkontrolované soubory nejsou součástí repozitáře, mapa používá skutečné existující `SmartIcon`: zákazníci, oblasti, potvrzení, evidence a výstraha. Čekající napojení bez chyby používá časový symbol. Není aktivní žádná chybějící ani vzdálená cesta. Nové soubory lze připojit po kontrole jejich obsahu a následném vizuálním ověření.

Ikony jsou dekorativní; význam sdělují přítomné texty. Jejich vzhled odpovídá schválené ploché rodině graphite `#243128` / lime `#75BD25`. Režim vysokého kontrastu zachovává texty a hodnoty i bez dekorativních obrázků.

## Význam obnovy

„Přehled načten“ označuje načtení této obrazovky. „Obnova přehledu každou minutu“ je pouze čtení metadat. Živé zdroje uvádějí „Při otevření seznamu“; stávající evidence není označena za automaticky synchronizovanou jen proto, že je připojená. Datum podkladu zdroje zůstává samostatně uvedené.

## Ověření

- Jednotkové regrese zachovávají význam neznámých hodnot, přesných desetinných řetězců, výchozího zdroje, soukromých polí a oddělených počtů. Doplňují rozdíl čekání/blokace a sémantiku navigace.
- Prohlížečová regrese používá syntetická data a stejné pořadí sedmi CSS souborů jako `index.html`, skutečné třídy sdíleného shellu a šířky 320, 375, 768, 1024, 1440 a 2048 px. Jde o izolovaný test komponenty se syntetickou navigací, nikoli snímek produkčního účtu. Externí webfont se nestahuje; prohlížeč může použít záložní písmo.
- Oprava ořezané navigace samostatně ověřuje rozměry všech 13 přímých odkazů, plné skutečné názvy, nulové přetečení navigace, jediný aktivní odkaz a otevření poslední oblasti. Snímek celé navigace zachycuje všechny její řádky.
- Prověřuje fokus po automatické i ruční obnově, detail ovládaný Enter/mezerníkem, přístupné hlavičky na mobilu, načtení dekorací, přetečení, chyby a zastaralá data, vyčištění po 403, pozdní odpovědi a zakázané zdroje.
- Dashboard nadále provádí pouze jeden metadatový GET při obnově. Test blokuje provoz mimo loopback, zápisy, úložiště prohlížeče a neúmyslné čtení všech zdrojů.

Finální vizuální výsledek se posuzuje z cloudových CI snímků. Nová sada OpenArt vyžaduje samostatnou kontrolu po dodání SVG; bezpečný fallback sám její dokončení nedokládá.
