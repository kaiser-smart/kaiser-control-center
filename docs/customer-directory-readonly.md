# Zákazníci: čtecí adresář firem a kontaktů

## Účel a rozsah

Zákaznický modul zobrazuje stránkovaná data z Vistosu přes chráněný backend. Nejde o zákaznický výběr modulu Pohledávky. Zdroj `DirectoryWithBranch` zahrnuje firmy i pobočky; počet záznamů se nesmí vydávat za počet samostatných právnických osob.

| Obrazovka | Adresa | Zdroj |
| --- | --- | --- |
| Zákazníci / výchozí seznam firem | `/zakaznici` | `DirectoryWithBranch` |
| Seznam firem | `/zakaznici/firmy` | `DirectoryWithBranch` |
| Seznam kontaktů | `/zakaznici/kontakty` | `Contact` |

Interní identifikátor modulu a dosavadní oprávnění zůstávají `vistos`. Původní `/vistos` a `/vistos/dashboard` mají přesnou kompatibilitu, která zachovává parametry a fragment a nahrazuje položku historie. Technická `/vistos/propojeni` se nepřevádí na zákaznickou stránku. Původní adresy nejsou samostatné cíle produkčního monitoru.

## Datový kontrakt

- `GET /api/customers/companies` čte `DirectoryWithBranch`.
- `GET /api/customers/contacts` čte `Contact`.
- Obě operace ověřují přihlášeného uživatele a existující `vistos:view` na backendu. Nezavádějí novou roli ani nemění přiřazení oprávnění.
- `page` začíná na 1, `pageSize` má rozsah 1–50 a výchozí hodnotu 25.
- Volitelné `id` označuje přesné zdrojové ID, nikoli název či textový dotaz.
- Kontakty navíc přijímají přesnou referenci `companyId`. Použití filtru vyžaduje ověření skutečného chování zdroje, nikoli pouhé HTTP 200.
- Pole se vybírají podle aktuálního runtime schématu. Nepodporované nebo prázdné údaje se nedoplňují odhadem.
- Počty, identita, pořadí a filtry mají vlastní kontroly. Neověřený zdroj se nesmí změnit na úspěšný prázdný seznam.
- Každá odpověď uvádí zdroj a čas načtení. Součet není považován za databázově atomický snapshot.
- Globální textové hledání není deklarované. Případné textové hledání v UI musí být výslovně označené jako filtr právě načtené stránky.

Odpověď rozlišuje `rows`, `pagination`, `source` a `capabilities`. Chyba načítání nesmí ponechat staré řádky pod nově zvoleným filtrem. Pomalá odpověď předchozího požadavku nesmí přepsat současný výběr.

## Význam vazeb

Zdrojový popisek `Contact.Parent_FK` není sám o sobě ověřením existence cílové firmy. Reference musí být jednoznačná; rozporná ID nebo neplatný formát se neřeší výběrem první hodnoty. Při zobrazení firmy přes přesné ID se musí ověřit identita vráceného záznamu. Pokud cílový záznam nebo typ vazby není potvrzen, UI uvede neověřenou vazbu a nepředstírá spárování.

Kontakty se neslučují podle stejného e-mailu nebo jména. Prázdný `Status_FK` neznamená neaktivní kontakt. Fakturační adresa se nevydává za adresní místo nebo GPS bod svozu. Zdrojová pole dostupnosti komunikace nejsou automaticky souhlasem s marketingem.

## Provozní hranice

Čtení probíhá při požadavku přes existující cloudový Vistos klient. Nezakládá druhou master databázi, import, worker ani periodickou synchronizaci. V prohlížeči se údaje neukládají do `localStorage`, `sessionStorage` ani IndexedDB. Zdrojové přihlašovací údaje zůstávají na backendu.

Otevření seznamu nemění firmy, kontakty, pohledávky, LeadHub profily, souhlasy ani zprávy. Neopravuje automaticky chybějící IČO a nezahajuje zákaznickou komunikaci. Sdílený limit Vistos požadavků zůstává v platnosti; jeho vyčerpání se zobrazuje jako dočasná nedostupnost, nikoli jako prázdná evidence. Stávající autentizační, bezpečnostní a kapacitní evidence backendu zůstává součástí běžného čtení.

Diagnostika Vistos → LeadHub má jiný účel než adresář. Její chyba není důkazem nedostupnosti celého čtecího adresáře a její uložené `ACTIVE` nesmí přebít aktuální chybový stav.

## Ověření před vydáním

1. API: nepřihlášený a zakázaný uživatel, neplatné stránkování, runtime schéma, nesouhlasící počty a identita, ignorované filtry, neověřené prázdné výsledky, konfliktní reference a chyby zdroje.
2. UI: načítání, chyba, opakování, prázdný seznam, stránkování, filtry aktuální stránky, bezpečné vykreslení cizího textu a odmítnutí opožděné odpovědi.
3. Navigace: přímé nové i původní adresy, parametry a fragment, historie, technické propojení, oprávnění a globální hledání obou seznamů.
4. Build: katalog konektoru, statické HTML, stylesheet, manifest monitoru a zachování kompatibilních stránek.
5. Produkce: konkrétní nasazený commit, živé stránky firem a kontaktů a přesná kontrola jedné dostupné vazby. Syntetické testy tento bod nenahrazují.

Živé výsledky a případná omezení se uvádějí až podle skutečného ověření konkrétního nasazení. Tento dokument neobsahuje produkční zákaznické záznamy ani jejich export.

Integrace do velkého `src/app.js` používá stávající verzovaný source bridge: čitelný patch `patches/receivables-current-finance.patch` obsahuje původní finanční úpravy i zákaznické routování. Build a vývojový server ověřují přesný vstupní a výsledný SHA-256; podklad a důkaz zachování finanční části jsou v `docs/receivables-ledger-publication.md`. Komponenta adresáře, styly a backend jsou samostatné běžné zdrojové soubory.
