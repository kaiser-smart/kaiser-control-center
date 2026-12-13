# SmartOdpady / Vistos — ověření 13. 12. 2026

Stav: částečně dokončeno. Produkčně nasazeny opravy položek a plánovacích intervalů. Celková úplnost importu není potvrzená.

## Nasazené změny
- [PR #340](https://github.com/kaiser-smart/kaiser-control-center/pull/340): ověřené názvy stavů a jednotek, původní ID zachována.
- [PR #341](https://github.com/kaiser-smart/kaiser-control-center/pull/341): verze 0.1.921 kvůli obnově cache modulů.
- [PR #342](https://github.com/kaiser-smart/kaiser-control-center/pull/342): vlastní Name a Description položky; vlastní název má přednost před katalogovým produktem, verze 0.1.922.
- [PR #343](https://github.com/kaiser-smart/kaiser-control-center/pull/343): plánování podle DateStart/DateEnd, verze 0.1.923. Nasazený commit b9c5f90e4b16dd6de0924248acba5794f611e85e; Cloudflare canonical deployment potvrdil úspěch 13. 12. v 16:01:22 SEČ.
- Před sloučením každého PR prošly všechny vrácené automatické kontroly. Sada pro intervaly zahrnuje helper, skutečnou normalizaci, SQL seznam v SQLite, hranice, firmy a zobrazení termínu.

## Potvrzený význam plánování
Petr Lichtenberg dne 13. 12. výslovně potvrdil:
- Začátek a Konec se stejným datem určují jeden plánovaný den.
- Různá data určují interval realizace včetně obou krajních dnů.
- Datum realizace neurčuje filtr Dnes ani zvolené období.

Aktivní kontrakt: plannedField=DateStart, plannedEndField=DateEnd, plannedDateRange=true, oba zdrojové sloupce ověřené. Časové složky se pro tento kalendářní filtr nepoužívají; původní úplné hodnoty zůstávají v datech. Neplatný, chybějící či obrácený interval zůstává bez ověřeného termínu. Staré kontrakty bez tohoto přepínače mají původní chování.

## Přepočet a nezávislá kontrola
Zpracováno 115406 existujících ServiceList firmy 1 v instalaci kaiserservis.myvistos.com. Změněny pouze odvozené sloupce planned_start, planned_end a planned_day, nikoli zdrojový fields_json, finanční hodnoty nebo záznamy ve Vistosu. Přepočet probíhal po 10 000 záznamech.

Následná čtecí kontrola po stejných dávkách porovnala odvozené hodnoty s původními DateStart/DateEnd:
- 115405 běžných záznamů, 0 rozdílů;
- 1 rozdělený záznam ServiceList 22310 / Smart f62b7363-d2f0-46a1-898a-584ff41c227c ověřen přes hydratující API: DateStart=2015-07-21T00:00:00, DateEnd=2015-07-22T01:00:00; indexy 2015-07-21 až 2015-07-22 potvrzeny samostatným čtením.
- Celkem 115406 zkontrolovaných záznamů, bez nalezené neshody.
- Jednorázová souhrnná kontrola celého payloadu v jednom SQL požadavku vrátila interní chybu D1; náhradní dokončená kontrola byla dávkovaná a pouze čtecí.

## Produkční API: hraniční dny
| Zakázka | Kontrolovaný den | Počet vrácených zakázek | HTTP |
|---|---|---:|---:|
| 2026016279 | 2026-11-22 | 0 | 200 |
| 2026016279 | 2026-11-23 | 1 | 200 |
| 2026016279 | 2026-12-18 | 1 | 200 |
| 2026016279 | 2026-12-19 | 0 | 200 |
| 2026000940 | 2026-11-11 | 1 | 200 |
| 2026000940 | 2026-12-03 | 0 | 200 |

Zakázka 2026016279 má plánovaný interval 23. 11.–18. 12. 2026. Zakázka 2026000940 je plánovaná na 11. 11., ačkoli datum realizace je 3. 12.; nové chování záměrně respektuje plán.

Výchozí period=today vracelo před opravou 0, po opravě 3 zakázky:
| Zakázka | Vistos Id | Plán od | Plán do |
|---|---|---|---|
| 2026016279 | 184449 | 2026-11-23 | 2026-12-18 |
| 2026016139 | 184309 | 2026-12-07 | 2026-12-18 |
| 2026016155 | 184325 | 2026-12-07 | 2026-12-16 |

U prvních dvou dnešních zakázek bylo při kontrole načteno 0 položek a itemsPartial=true. Úplnost jejich položek ještě není potvrzená. Kontrolu třetího detailu přerušilo vypršení přihlášení konektoru; nebyla vydávána za úspěšnou. Počet bez ověřeného termínu klesl na 26. Prosincový seznam podle nově potvrzeného plánování vracel 99 dostupných zakázek; jde o jiné věcné vymezení než původní výběr podle realizace.

## Další kontrolované příklady
| Zakázka | Stav zdroje | Porovnané položky | Výsledek |
|---|---|---:|---|
| 2026000940 | Vyfakturovaná | 1 | itemsPartial=false |
| 2026000944 | Vyfakturovaná | 1 | itemsPartial=false |
| 2026000948 | Vyfakturovaná | 1 | itemsPartial=false |
| 2026015226 | Měsíční fakturace | 2 | compared, run 245426aa-2b4f-417d-9ce5-a196ef721bac |
| 2026015300 | Nefakturovatelná | 1 | compared, run 8578da2f-573c-41a9-9eed-50c9ce4a2535 |
| 2026015315 | Realizovaná | 1 | compared, run 2b8fe754-4a24-43a7-9f77-c18c16b28f2d |
| 2026015337 | Storno zakázky | 16 | compared, původní run 82eba8bb-29f2-416d-8308-9040cb811851 |

U zakázky 2026015337 všech 16 množství a jednotkových cen odpovídalo živému Vistos UI. Po opravě registru bylo všech 16 položek znovu načteno, run 48e3ed6d-029d-4afc-95c1-6d9bdf1b0d37, added=0, changed=16, missing=0, itemsPartial=false. API potvrdilo vlastní názvy a poznámky, zejména:
- položka 571924: Přistavení Abroll kontejneru na lokalitu, jednotka přistavení;
- položka 571925: Svoz Abroll kontejneru na koncovku, jednotka svoz;
- položka 571938: Pronájem kontejneru objem 5 - 40 m3, jednotka ks.
HTML poznámky se zobrazují escapované; nevkládá se aktivní HTML zdroje.

## Ověřený číselník
| ID | Přesný název |
|---|---|
| 14521 | Plánovaná |
| 14522 | Realizovaná |
| 14524 | Spárovaná (k fakturaci) |
| 14525 | Vyfakturovaná |
| 15765 | Nefakturovatelná |
| 15894 | Storno zakázky |
| 16556 | Měsíční fakturace |

Zdroj: skutečné option values filtru stavů /#/ServiceList v přihlášeném Vistosu, nikoli odhad podle čísel. Jednotky doložené zdrojovým UI a vazbami položek: 14623=vzorek, 14608=t, 14645=přistavení, 14644=svoz, 14550=ks. Ostatní jednotky se nedoplňují odhadem.

## Přístup a zobrazení neúplnosti
- Firma 1: seznam i vybrané detaily HTTP 200.
- Firma 2 pro přihlášeného uživatele: HTTP 403 vistos_company_forbidden, zopakováno i po aktivaci intervalů.
- Neúplná historie i nedoplněné položky byly ověřeny jako viditelně označené v produkčním webu před odpojením počítače.
- Verze 0.1.921 měla v produkčním prohlížeči potvrzený slovní stav a jednotku; po nasazení 0.1.922 a 0.1.923 se ověřovalo API. Závěrečná vizuální regrese těchto dvou verzí zůstává otevřená, protože počítač se odpojil.

## Poslední známý stav a otevřené kroky
- Přednostní průchod Modified 1. 12. 2026–1. 1. 2027: 380 / 1207, partial, při poslední kontrole bez error_code.
- Celkem importováno 115406 hlaviček; poslední nezávislý výpočet čekajících položek: 159.
- Sdílený limit 60 požadavků Vistosu za minutu nebyl navyšován ani obcházen. Při HTTP 429 se ověřoval checkpoint před pokračováním.
- Automatický runner zůstává aktivní a nejprve snižuje frontu položek pod svůj backlog limit.
- Je třeba dokončit import, ověřit čerstvé dnešní zakázky včetně položek, doplnit průběžnou aktualizaci po pevném prosincovém okně a ověřit případné další uživatelské firemní rozsahy.
- Odvozené interní kategorie/filtry stavů zatím nejsou plně namapované na všechny původní stavy; zdrojový slovní stav je zobrazen samostatně.
- Přihlášení konektoru vypršelo; byla vyvolána žádost o obnovení. Načítání a kontrola přes konektor čekají na obnovení, kontrola databázových indexů byla dokončena nezávisle.

Akceptace celého úkolu: zatím NE. Intervalové filtrování a vlastní názvy položek jsou nasazené a výše doložené.
