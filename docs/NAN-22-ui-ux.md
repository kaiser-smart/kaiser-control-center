# NAN-22 — UI/UX a ověření

Stav k 14. 12. 2026: grafické a funkční úpravy jsou připravené ve větvi `codex/nan-22-simple-access`, kandidátní verze `0.1.944`. Tento dokument doplňuje [pravidla jednoduchých přístupů](NAN-22-simple-access.md) a [zadání NAN-22](https://linear.app/nanolab/issue/NAN-22/smart-odpady-overit-hp-opravneni-a-zobrazeni-podle-roli). Rozlišuje implementaci, již provedené kontroly a zbývající ověření.

Poslední nezávislá čtecí kontrola produkce v 11:06 Praha potvrdila verzi `0.1.941`, commit `889a322bb82294b8e6c29ee3250ffe741b743068` a úspěšné [nasazení Cloudflare Pages](https://5e2c6932.kaiser-control-center.pages.dev). Tato verze obsahuje opravu Vistosu z main; není nasazením NAN-22. Do základu větve byla následně zahrnuta také úprava Vistos UI z main `4e6ecc20fe219f78072c285c72a0c460d38aa4e7` (#363, `0.1.942`). Zahrnuty jsou rovněž navazující změny main `6580040` (#364 a #365). Toto pokračování nemění produkční účty ani data.

## Referenční vzhled a rozsah

Úprava zahrnuje osobní přehled na HP, správu přístupů a kartu zaměstnance. Používá společné komponenty `SmartIcon`, existující mobilní uspořádání a proměnné tématu aplikace. Zachovává Quicksand, neutrální plochy, jednotné rozestupy, tenké okraje a střídmé zvýraznění.

Živé `GET /api/theme-settings` potvrdilo základní barvu `#75bd25`, text `#1f2921`, doplňkový text `#667064`, bílé karty, zaoblení karet 18 px a tlačítek 14 px. Upravené styly čerpají tyto hodnoty z tématu; na úzkých obrazovkách zmenšují vnitřní odsazení a zaoblení na 12 px. Nová pravidla zaměstnanecké karty jsou omezena na její modul.

## Nález → rozhodnutí → dopad

| Nález | Implementované rozhodnutí | Dopad na používání |
| --- | --- | --- |
| Přehled přístupů a osobní karty používaly odlišné rámečky, povrchy a velikosti. | Navázání na společné barvy, zaoblení a stíny; u HP jednotná struktura ikona, název, stav, vysvětlení a proklik. | Modul vizuálně odpovídá ostatním částem aplikace a má čitelnou hierarchii. |
| Jméno, pracovní zařazení a tlačítko Upravit se na kartě opakovaly. | Jedna hlavička se stavem, kontakty a hlavní akcí. Přepínač zaměstnance se nabízí pouze při více dostupných kartách. | Kratší karta a jednoznačné místo pro úpravu, zejména na mobilu. |
| Dlouhá řada sekcí zabírala na mobilu prostor. | Sekce mají jednotné ikony a názvy; mobil používá společný výběr „Sekce karty“. Zůstávají jen sekce povolené danému uživateli. | Dostupná navigace bez roztažení celé stránky. |
| Záložkám chyběla úplná vazba na panel a ovládání klávesnicí. | `tablist`, `tab`, `tabpanel`, propojení ARIA, jediná aktivní položka v tabulátorovém pořadí, šipky, Home/End a obnova fokusu po překreslení. Mobil vrací fokus do výběru sekce. | Předvídatelné ovládání bez myši a viditelný fokus. |
| Formulář přístupu míchal kontakty, pracovní zařazení a vysvětlení práv. | Oddělené skupiny „Kontaktní údaje“ a „Pracovní zařazení a přístup“. Jedna role, jeden nadřízený a živý souhrn „Uvidí / Může / Schvaluje“. Přehled všech osmi rolí je rozbalovací. | Admin vidí důsledek volby přímo u polí; dlouhý katalog nepřekrývá hlavní práci. |
| Překreslení při chybě nebo změně role mohlo zahodit rozepsané hodnoty. | Zachování kontaktů, role, nadřízeného, oddělení a stavu přihlášení; validace přesune fokus na relevantní pole. Chyba uložení ponechá návrh pro opakování. | Oprava formuláře nevyžaduje opakované zadávání. Změna role ve formuláři sama nepředstírá uložení. |
| Nedostupná část termínů mohla vypadat jako úplný přehled s nulou. | Rozlišení načítání, nedostupných dokumentů, částečně nedostupných termínů a skutečně prázdných dat. `aria-busy`, textové vysvětlení a zpráva o chybě. | Výpadek zdroje není zaměněn za potvrzení, že uživatele nic nečeká. |

Důležité stavy vysvětluje text; barva ani ikona nejsou jejich jediným nositelem. Formulář používá popisky, vysvětlení kontaktního požadavku, typ `tel`, automatické doplnění a živě oznamovaný souhrn role. Záložky mají minimální výšku 44 px, rozbalení katalogu 48 px a kontaktní odkazy na mobilu 44 px; telefon a e-mail jsou přímé odkazy.

## Přístupy a soukromí

Grafika vychází ze stejného rozsahu jako backend. Cílová pravidla a podrobná matice jsou v [NAN-22-simple-access.md](NAN-22-simple-access.md); zde jsou zásadní dopady na UI:

- Přístupy a nadřízeného spravuje pouze Admin. Vedení nemá dřívější testovací administrátorskou výjimku. Existující individuální zákazy se zachovávají.
- Řidič a Pracovník používají vlastní personální údaje a přidělenou práci. Pracovní přehled vedoucího vychází z přímých podřízených, nikoli ze shodného názvu oddělení.
- Samotná podřízenost neotevírá smlouvy, soukromé poznámky, historii ani zdravotní dokumenty. Omezená karta tyto sekce ani jejich data nepožaduje; ochrana platí také pro přímé API a soubory v R2.
- Propojená karta používá autoritativní uživatelský adresář a stabilní identitu. Personální karta bez účtu nedostává automaticky přihlášení. Neznámá či neaktivní identita žádosti se odmítne.
- HP nabízí povolené cíle a přímé adresy jsou chráněné. Schvalování a jeho seznam používají stejná pravidla; oprávněný rozsah se filtruje před limitem a souběžné rozhodnutí nepřepisuje uzavřenou žádost.
- Změna účtu nebo rozsahu zamkne a obnoví relaci, vyčistí citlivý stav a odmítne pozdní odpovědi. Výpadek adresáře neobnovuje stará výchozí oprávnění.

Tato iterace nezavádí hromadnou změnu účtů, databázovou migraci, import dokumentů Pinya ani nový proces školení. Funkční spuštění těchto navazujících částí zůstává předmětem NAN-21.

## Ikony OpenArt

Pro tuto úpravu byly v OpenArtu vytvořeny a do UI zapojeny tři vektorové motivy: **oko — Uvidí**, **klíč — Může**, **dokument se zatržítkem — Schvaluje**. Poslední motiv se používá také u schválení na HP. Použit byl Recraft V4.1 ve vektorovém režimu quality, poměr 1:1, jednoduché 2D linky a zelený akcent.

Výsledky jsou v uživatelem zvoleném projektu **SMART ODPADY | Vistos** (`OmWG2D4lP0fTZSB6JwhF`). Uživatel dodal export SVG; všechny tři originály jsou zachované v [docs/icon-reference/nan22](icon-reference/nan22/). [Záznam generací](nan22-openart-icons.json) obsahuje prompty, identifikátory, zdrojové adresy a SHA-256 originálů i dodaného archivu. [Provenance použitých ikon](icon-provenance.json) doplňuje přesnou transformaci a hash výsledného SVG.

[Opakovatelný import](../scripts/import-nan22-openart-icons.mjs) nejprve ověřuje zdrojové hashe, odstraní původní pozadí a dlaždici u klíče, zprůhlední bílé otvory a sjednotí barvy s grafitovou a zelenou paletou aplikace. Zachovává geometrii použitých cest; jednotným měřítkem a posunem je vystředí do prostoru 20 × 20 na plátně 24 × 24. Nevznikla ručně kreslená náhrada. Výsledek prošel vizuální kontrolou při 24 a 200 px a kontraktem ikon.

## Průběžně ověřené výsledky

Níže jsou výsledky již provedených kontrol v izolovaném cloudovém pracovním prostředí před uzavřením finálního UI/ikonového commitu. Testy používají syntetické identity a data. Nejde o nové výsledky GitHub CI ani o ověření produkčních zaměstnaneckých účtů.

| Kontrola | Výsledek |
| --- | --- |
| Jednoduché přístupy a související negativní scénáře | 53/53 prošlo |
| Smart konektor | 63/63 prošlo |
| Regrese zdroje a UI pohledávek | Původních 28/28 prošlo; navazující cílený běh po aktualizaci otisků v6 prošel 9/9 |
| Kontrakt ikon po integraci OpenArt | 72 kontrol prošlo |
| Syntaxe/lint | 1 017 JS/MJS souborů prošlo |
| Build | 58 rout prošlo |
| WebKit zaměstnanci a přístupy | 24/24 kombinací: 8 rolí × 375/768/1440 px, včetně negativních scénářů |
| WebKit PWA | Profily iPhone, simulovaný standalone a desktop prošly |
| Relace a offline regrese | 11 scénářů prošlo |

Otisky zdroje pohledávek ve verzi v6 nadále nezávisle připínají celý vstupní i cílový soubor; sladění UI neoslabilo kontrolu výsledku aplikovaného patche.

Browser sada byla doplněna o zachování rozepsaného formuláře po validaci a HTTP 503, opakované uložení, živou změnu role a fokusu, rozbalení katalogu a klávesnicovou navigaci záložek. Aktuální WebKit matice prošla 24/24. Navazující cílené ověření formuláře a délky stránky prošlo u Admina, Vedení a Kanceláře. Oprava prázdných řádků desktopové mřížky odstranila 1 692 px prázdného prostoru pod obsahem; ostatní moduly neovlivňuje.

Publikovaný commit `9fe1ef2b8a37217ddf1cb930f6e8f193e57b108d` následně úspěšně prošel celým [GitHub CI NAN-22](https://github.com/kaiser-smart/kaiser-control-center/actions/runs/49278751347), včetně matice 24 kombinací v Chromium i 24 ve WebKit a skutečných handlerů relace. Běh přikládá artefakt `nan-22-access-proof`. Navazující opravy regresních podkladů a vlastního hlášení problémů procházejí novým CI na aktuálním commitu [PR #367](https://github.com/kaiser-smart/kaiser-control-center/pull/367); stav původního běhu není vydáván za výsledek pozdějšího commitu.

## Kontroly před sloučením a nasazením

1. U každé další změny ověřit stejnou matici na Chromium a WebKit pro přesný publikovaný commit.
2. Ověřit přesný finální commit PR a úspěšné GitHub Actions; aktuální odkazy na běhy a artefakt `nan-22-access-proof` jsou uvedené v PR.
3. Po konkrétním schválení sloučení/nasazení ověřit produkční commit, skutečné vazby nadřízených a povolené i zakázané scénáře oprávněných testovacích účtů. Bez produkčního ověření neuzavírat funkční nasazení NAN-22.

Fyzický iPhone, skutečně instalovaná PWA a aktualizace mezi dvěma skutečnými buildy nejsou simulací doložené. Návrat k předchozímu kódu by vrátil také širší původní pravidla přístupu; postup a rizika jsou popsány v implementačním dokumentu.

## Podklady v repozitáři

- [UI a obsluha formulářů](../src/app.js), [osobní přehled](../src/components/EmployeeHomeSummary.js), [mobilní uspořádání](../src/mobileWorkspace.js), [styly](../src/styles.css).
- [Browser scénáře](../scripts/employees-module-browser.test.mjs), [test osobního přehledu](../scripts/simple-access-ui.test.mjs), [workflow přístupů](../.github/workflows/simple-access.yml).
