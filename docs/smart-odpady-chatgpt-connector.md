# Smart-odpady: konektor celé aplikace pro ChatGPT

## Připojení

- MCP: `https://smart-odpady.ai/smart-mcp`, Streamable HTTP, JSON-RPC POST.
- OAuth issuer: `https://smart-odpady.ai/smart-oauth`.
- Resource metadata: `https://smart-odpady.ai/.well-known/oauth-protected-resource/smart-mcp`.
- Authorization metadata: `https://smart-odpady.ai/.well-known/oauth-authorization-server/smart-oauth`.
- OAuth klient: DCR, PKCE S256, `token_endpoint_auth_method=none`.
- Rozsah připojení: `smart:read smart:write offline_access`.
- Balíček pluginu: `integrations/chatgpt-plugin/smart-odpady`.

Připojení používá existující přihlášení Smart-odpady a stránku souhlasu. Nevyžaduje nový účet u externího poskytovatele ani kopírování hesla/API klíče do chatu. Plugin přebírá současné ikony aplikace: velké logo a menší ikonu pro composer. Autorizační stránka obsahuje plné logo Smart-odpady a favicon.

Pro přímé použití v cloudovém chatu vytvořte v administraci ChatGPT **Plugins → Add → Create MCP plugin** nad uvedeným MCP URL, zvolte OAuth a Dynamic Client Registration (DCR). Ověřte automaticky zjištěný issuer a všechny tři OAuth endpointy. Pro úplný přístup nastavte rozsahy `smart:read smart:write offline_access`; stále platí aktuální aplikační oprávnění uživatele. Jako ikonu lze nahrát `integrations/chatgpt-plugin/smart-odpady/assets/logo.png`. Samotné uložení přenosného ZIP balíčku nemusí vytvořit cloudové připojení a může být v katalogu označeno pouze pro desktopovou aplikaci.

ChatGPT může spojit základní, výchozí a nástrojové scopes bez odstranění duplicit. OAuth proto opakované známé scopes normalizuje na jedinečný seznam. Neznámé scopes ani požadavek bez `smart:read` nepřijímá.

HTML formulář souhlasu používá `Referrer-Policy: same-origin`, aby prohlížeč při stejnodoménovém POST zachoval správný `Origin`. Cizí a neprůhledné (`null`) původy se nadále odmítají; jednorázový souhlas zůstává svázaný s uživatelem a zabezpečenou cookie. JSON, tokenové odpovědi a přesměrování používají `no-referrer`.

OAuth podporuje také Cloudflare MCP Portal s DCR a PKCE S256. Pro server `smart-odpady-api` v účtu Smart-odpady používá správce přesný callback dashboardu a uživatel `https://mcp-portal.smart-odpady.ai/servers-callback`. Volba sdíleného callbacku Cloudflare je pro tento server vypnutá. Server kontroluje přesnou shodu s povolenými adresami i s registrací konkrétního klienta. CSP formuláře souhlasu povoluje pro dané přihlášení odpovídající návrat do portálu či dashboardu, nebo stávající návrat do ChatGPT.

## Rozsah

Katalog generovaný ze skutečných Pages API handlerů zahrnuje uživatelské operace celé aplikace. V době prvního vydání obsahuje 366 operací. Zahrnuje i reexportované routy a polymorfní příkazy pošty/datových schránek. `smart_odpady_list_operations` vrací aktuální přehled; `smart_odpady_get_operation` poskytuje skutečnou metodu, cestu, parametry, názvy vstupních polí, příkazy a původ v kódu. Zjištěné názvy polí nejsou úplným validačním schématem: povinnosti, typy a obchodní pravidla nadále určuje původní handler.

Čtení i zápis běží pod identitou připojeného uživatele a používají stejná aplikační oprávnění jako prohlížeč. Aktivní role `admin` má plná práva také v Zakázkách, Integracích a při práci s finančními a osobními údaji; u ostatních rolí zůstávají samostatné granty Vistos. Firemní scope, existující potvrzení a provozní přepínače nadále vynucuje původní API. OAuth scope nemění roli ani tyto podmínky.

`smart_odpady_status.effectivePermissions` vrací skutečná aktuální oprávnění po vyhodnocení role. Naproti tomu `user.permissions` obsahuje pouze uložené individuální granty, takže krátký seznam u administrátora neznamená omezený přístup. Výpis zahrnuje moduly katalogu i aplikační oprávnění; dostupnost konkrétní obchodní akce stále závisí na jejím handleru a provozních přepínačích.

Hranice současné aplikace: moduly **Servis vozidel** (`service-maintenance`) a **Odběrové trasy** (`sampling-routes`) jsou připravené frontendové obrazovky bez provozního backendu. Část vozového parku rovněž popisuje jen plánované API kontrakty, které server neimplementuje (například vytvoření/mazání vozidla, závady, servisní záznamy a dokumenty vozidla). Konektor zpřístupňuje existující skutečné operace; tyto chybějící produktové funkce nevydává za funkční CRUD.

Z katalogu jsou důvodově vyřazeny pouze infrastrukturní endpointy (přihlášení prohlížeče, webhooks, callbacky, cron a interní služby), pomocné soubory a metody vracející vždy 405. `/api/me` vyžaduje webovou session; stejnou identitu konektor poskytuje přes `smart_odpady_status`. Úplný seznam výjimek je v generovaném katalogu. Nevytváří se přístup k interním servisním tajemstvím.

## Nástroje

| Nástroj | Účel |
| --- | --- |
| `smart_odpady_status` | Připojený účet, aktuální práva, scopes a rozsah katalogu |
| `smart_odpady_list_operations` | Vyhledání operací podle modulu, účinku a textu, stránkování |
| `smart_odpady_get_operation` | Podrobnosti skutečné operace a vstupů |
| `smart_odpady_read` | Čtení aplikačních dat a příloh |
| `smart_odpady_write` | Změny dat, nastavení, přístupů a synchronizace |
| `smart_odpady_delete` | Mazání a smíšené operace obsahující odstranění |
| `smart_odpady_send` | Odeslání a změny s oznámením nebo jiným vnějším podáním |

Smíšené endpointy jsou označené podle nejsilnějšího možného účinku. Proto například editace konceptu přes společný poštovní endpoint může patřit pod `delete`, pokud daný endpoint podporuje nahrazení původního konceptu. Každý zápis má konzervativní MCP anotaci `destructiveHint=true`; skutečné odesílání vyžaduje výslovné zadání příjemce a obsahu uživatelem.

Přílohy lze předávat jako multipart textová pole a base64 soubory do celkové velikosti 4 MiB. Jedna odpověď MCP je omezená na 2 MiB. Binární přílohy lze číst po rozsazích `byteRange`; velké seznamy se čtou pomocí parametrů stránkování původního API. Hlavičky oprávnění ani URL cílového serveru nejsou uživatelským vstupem.

## Zápisy, audit a opakování

Každý zápis vyžaduje `requestId`. Konektor před voláním atomicky rezervuje dvojici uživatel + requestId v `DB_CORE`. Opakování stejného pokusu nevolá handler znovu; odlišná data se stejným ID jsou odmítnuta. Ukládají se pouze identifikátory, hash požadavku, čas, HTTP stav a výsledek. Těla zpráv, soubory, tokeny ani obsah požadavku se do této evidence neukládají.

Výpadek po spuštění handleru nebo nejasná odpověď poskytovatele se označí `uncertain`. Stejný pokus se neopakuje; nejdříve se ověří cílový záznam čtením. Také opakované volání po potvrzeném zápisu vyžaduje readback, protože audit neuchovává osobní obsah odpovědi. Vlastní idempotence a schvalování původních modulů zůstávají v platnosti.

HTTP 202 znamená pouze přijetí operace (`accepted`), nikoli její dokončení. Vrací se `readbackRequired: true`; konečný výsledek se zjistí stavovým API příslušného modulu.

OAuth ukládá jen SHA-256 hashe náhodných neprůhledných tokenů. Access token trvá hodinu; grant/refresh nejvýše 30 dní. Refresh se rotuje a opakované použití zruší celý grant. Uživatel, jeho aktivita a oprávnění se načítají z aktuálního adresáře. Selhání adresáře přístup zamítne. Pro odebrání připojení je implementovaný OAuth revocation endpoint.

## Nasazení a kontrola

Vše běží v existující cloudové aplikaci. Není potřeba nový secret ani binding. Idempotentní inicializace konektoru vytváří vlastní tabulky `smart_connector_*` v existujícím `DB_CORE`; nepřevádí obchodní data ani nemění práva uživatelů. Osobní kontroly oznámení používají samostatnou tabulku `notification_reviews` v existujícím `DB_MESSAGES` podle migrace `migrations/modular/messages/0011_notification_reviews.sql`. Tabulka se může idempotentně vytvořit při prvním platném oprávněném zápisu ke skutečně existujícímu oznámení. Čtení ji nevytváří. Komunikace používá existující tabulky a novou migraci nepotřebuje. Původní `/mcp`, `/authorize`, `/oauth/token` a globální metadata patří Forpsi a zůstávají zachována.

```sh
npm run test:smart-connector
node scripts/auth-session.test.mjs
node --test scripts/forpsi-oauth-pages.test.mjs
npm run lint
npm run build
```

Generovaný katalog je součástí repozitáře. Při změně API spusťte `node scripts/generate-smart-connector-catalog.mjs`. CI a build používají `--check`, takže nový endpoint nelze tiše vynechat. Všechny konektorové testy běží i ve stávajícím produkčním deploy guardu. Nasazení probíhá přes existující Cloudflare Git integration z aktuální čisté větve `main` a `scripts/pages-cloud-build.mjs`; guard se neobchází.

Po nasazení ověřte metadata, MCP initialize/tools/list, odmítnutí neoprávněného tools/call a skutečné OAuth připojení. Úspěšný build sám o sobě nedokazuje přihlášení konkrétního uživatele. Integrační testy zápisu používají izolovanou SQLite databázi, nikoli produkční obchodní záznamy.

## Zápis v Komunikaci a Oznámeních

Od verze 0.1.912 konektor zpřístupňuje také provozní zpracování nespárovaných odpovědí a osobní kontroly oznámení. Všechny níže uvedené PATCH operace patří do `smart_odpady_write`, vyžadují `smart:write` a jedinečné `requestId`. Současně se kontroluje aktuální aktivní uživatel a aplikační oprávnění. Zápisy přijímají pouze JSON, vyžadují vlastní Origin a odmítají neznámá pole.

### Komunikace: nespárované odpovědi

| Operace | Vstup a výsledek |
| --- | --- |
| `GET /api/communication/unmatched-replies` | `status`: `manual_queue` (výchozí), `reviewed` nebo `all`; `limit`: 1–100 (výchozí 50); `offset`: 0–100000. Vrací `items`, `total`, `limit`, `offset`, `nextOffset`. |
| `GET /api/communication/unmatched-replies/{id}` | Vrací `item`, jeho `updatedAt` a bezpečně omezený `lastReview` s poslední poznámkou, autorem a časem kontroly. |
| `PATCH /api/communication/unmatched-replies/{id}` | Vyžaduje `expectedUpdatedAt` z aktuálního načtení a alespoň jednu skutečnou změnu nebo poznámku. Vrací uložený `item` a `auditId`. |

Čtení vyžaduje `settings:view`, zápis současně `settings:view` a `settings:manage`. Před mutací se oprávnění znovu ověří v živém adresáři; výpadek adresáře nepovolí náhradní identitu.

Povolená pole PATCH:

- `expectedUpdatedAt`: poslední načtená hodnota `item.updatedAt`; chybějící hodnota vrací 428 a zastaralá 409.
- `assignedToUserId`: ID aktivního uživatele z adresáře; `null` ruší přiřazení. Jméno doplní server.
- `status`: `manual_queue` nebo `reviewed`. Přechod do `reviewed` vyžaduje neprázdnou `note`.
- `note`: poznámka do 2000 znaků.

Změna fronty a její auditní událost se ukládají atomicky v `DB_MESSAGES`. Souběžně zastaralý zápis se odmítne a nevytvoří falešný audit. Původní přijatá zpráva, důvod nespárování a provider data se nepřepisují. Konektor neodhaluje `raw_payload` ani neotevírá poskytovatelské webhooky. Označení `reviewed` eviduje lidské posouzení; automaticky zprávu nepáruje a nic neodesílá.

### Oznámení: vlastní kontrola a poznámka

| Operace | Vstup a výsledek |
| --- | --- |
| `GET /api/notifications/{id}/review` | Vrací vlastní `review` přihlášeného uživatele. Bez uložené kontroly vrací `reviewed: false`, prázdnou poznámku a `revision: 0`. Oznámení musí existovat. |
| `PATCH /api/notifications/{id}/review` | Vyžaduje `expectedRevision` a alespoň `reviewed` nebo `note`. Vrací uloženou vlastní `review`. |
| `GET /api/notifications` | U každé položky vrací také vlastní `review`; původní filtry a stránkování zůstávají platné. |

Čtení vyžaduje `reports:view`, zápis navíc `reports:edit`. Platí také původní omezení centrálních oznámení na role `admin`, `management` a `kancelar`. Samotné právo číst nezakládá právo zapisovat.

Povolená pole PATCH:

- `expectedRevision`: nezáporné celé číslo z posledního načtení, pro první kontrolu `0`. Souběžně změněná revize vrací 409.
- `reviewed`: skutečná logická hodnota `true` nebo `false`.
- `note`: text do 2000 znaků; prázdný řetězec poznámku vymaže.

Identitu autora určuje přihlášení; tělo nesmí obsahovat `userId`. Každý uživatel má vlastní kontrolu a poznámku. Vynechaná pole se zachovají. Změny nezasahují do `notification_logs`, stavu doručení, příjemců, počtu pokusů ani obsahu zprávy a nespouštějí opětovné odeslání. Při nejistém výsledku nejprve načtěte vlastní kontrolu; při opakování téhož MCP požadavku zachovejte stejné `requestId`.

Testy obou oblastí pokrývají skutečné uložení a následné načtení v izolované SQLite databázi, oprávnění, odmítnutí cizího Origin, konflikt revizí, izolaci osobních kontrol a atomický audit. Integrační test navíc provádí oba zápisy i čtení přes skutečnou OAuth/MCP transportní vrstvu a ověřuje idempotentní opakování. Testování neposílá zprávy ani nemění produkční záznamy.
