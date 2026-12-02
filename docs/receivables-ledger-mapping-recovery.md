# Mapování faktur: dokončený snímek a opakované čtení

Mapování vybírá pouze poslední dávku `vistos_invoice_snapshot` ve stavu
`snapshot`. Novější běžící nebo chybná dávka ani inkrementální staging ji
nesmějí nahradit. Pokud dokončený snímek chybí, náhled zůstává prázdný.

První výpočet načte všechny řádky dokončeného snímku. Používá indexovaný
kurzor `(batch_id, row_number)`, nikoli rostoucí OFFSET; limit zákazníků nikdy
neořezává faktury vstupující do součtů. Po čtení ověří revizi a počet řádků.
Souběžně změněný nebo neúplný zdroj vrátí `receivables_snapshot_changed`.

Základní agregace nejvýše 250 zákazníků a souhrn všech faktur se ukládá do
stávajícího privátního `R2_ARCHIVE` pod `receivables/ledger-mapping/v1/`.
Jeden objekt na snímek se přepisuje. Platnost je nejvýše pět minut a končí
také změnou snímku, jeho metadat nebo účetního dne. Každá atomická aplikace
změn faktur dostane novou `mappingRevision`, i při stejném časovém razítku
a nezměněném počtu řádků. Neúspěšná transakce revizi neposune.

Výsledky živé diagnostiky zákazníků, manažerů a schématu se do cache
neukládají. Přístup k API nadále vyžaduje `receivables:manage`.
Výpočet nemění ledger, Vistos, úhrady ani komunikaci zákazníkům.

Produkční konfigurace již obsahuje `R2_ARCHIVE`; nejsou potřeba migrace
ani nové prostředky. Pokud cache chybí nebo selže, provede se bezpečné čtení
zdroje; toto je funkční fallback, nikoli záruka snížení zátěže. První výpočet
po invalidaci stále zpracuje celý snímek a souběžné studené požadavky mohou
výpočet zopakovat. Zátěž ostatních modulů tato změna sama neřeší.

Ověření: `npm run test:receivables`, syntaktická kontrola a build.
Nový test se skutečným SQLite snímkem 32 906 faktur kontroluje úplné
součty, 33 čtení první agregace a nula dalších čtení faktur při opakovaném
náhledu. Dále pokrývá nedokončené dávky, změnu revize/dne, expiraci a výpadek
cache, přesné hranice stránek a změnu zdroje během čtení.

Po nasazení ověřit dvě po sobě jdoucí načtení stejného snímku, aktuálnost
součtů po importu a D1 zátěž. Zelené testy neprokazují odstranění všech
produkčních příčin přetížení. Rollback je návrat předchozího kódu; odvozenou
cache lze ponechat, starší kód ji nepoužívá.
