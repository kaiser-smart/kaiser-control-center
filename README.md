# Smart odpady

Interní provozní systém pro správu odpadových služeb, vozového parku, servisních hlášení, tras, zákazníků, nákladů a reportů.

## Rozsah první verze

- HP / hlavní rozcestník s 12 moduly.
- Routing pro hlavní modulové stránky.
- Připravené skeleton routy pro budoucí modulové dashboardy.
- Statická konfigurace modulů v `src/data/modules.js`.
- Lokální SVG komponenty ikon v `src/components/icons/`.
- Passwordless přihlášení přes jednorázový kód.
- Cloudflare Pages Functions pro auth API.
- Cloudflare D1 připravené pro trvalé ukládání změn uživatelů a zaměstnaneckých metadat.
- Cloudflare R2 připravené pro soubory dokumentů v kartě zaměstnance.
- Centrální RBAC práva v `src/permissions.js`.
- Filtrování menu a akcí podle role.
- Lokální mock režim bez Twilio účtu.

## Pneumatiky

`/pneumatiky` je plnohodnotný modul Kaiser Control Center. Evidence pneumatik, měření dezénu, servisní historie, náklady a audit běží přes chráněné Pages API a Cloudflare D1. Přístup se řídí oprávněním `tyres:view`, zápisy vyžadují `tyres:edit` a jednorázový převod historických dat `tyres:manage`.

Veřejná externí aplikace se už do pracovního toku neotevírá. Automatické objednávky, zprávy mimo KCC a autonomní změny stavu jsou vypnuté.

## Hlášení řidičů: partslink24 VIN pilot

Vyhledání náhradních dílů podle VIN přes partslink24 je zatím pouze read-only / pilot Autopilota pro osobní vozidla. Nákladní vozidla jsou mimo tento pilot a potřebují samostatné ověřené řešení. partslink24 nemá v projektu dostupné API, proto se ověřuje server-side browser automation mimo produkční UI. Pilot nesmí objednávat díly, měnit data v partslink24 ani ukládat heslo/cookies do logu.

Dokumentace pilotu je v `docs/PARTSLINK24_VIN_PILOT.md`.

partslink24 licence je pilotní měsíční licence. Pokud se pilot osvědčí, je potřeba obnovit platbu. Nepřidávat žádnou automatickou platbu.

## Spuštění lokálně

```bash
npm run dev
```

Bez správce balíčků lze spustit přímo:

```bash
node scripts/serve.mjs
```

Lokální server obsahuje vývojový mock login nad kontakty z veřejné stránky Kaiser servis:

- `oplustil@kaiserservis.cz` / role admin
- ostatní osobní kontakty z https://www.kaiserservis.cz/kontakty/ podle přiřazené role
- kontakty importované z `Contact.xlsx` v `functions/_lib/contact-users.js`
- vybraní uživatelé převzatí z hotového modulu Pneumatiky
- ověřovací kód `123456`

Mock login je určený jen pro lokální vývoj.

## Přístupová práva

Práva jsou řízená centrálně v `src/permissions.js` přes role:

- `admin`
- `management`
- `kancelar`
- `garazmistr`
- `dispecer`
- `ridic`
- `pracovnik`
- `readonly`

Na uživateli se nastavuje jedna pracovní role a jeden přímý nadřízený. Přístupy, účty a nadřízené spravuje pouze aktivní Admin. Pravidla rolí jsou společná pro UI i API; starší browserová role matice je nemůže přepsat. U propojené zaměstnanecké karty je autoritou role a nadřízeného uživatelský adresář. Personální karta bez účtu sama nezakládá přihlášení.

Každé pravidlo má tvar `moduleId:action`, například `absence:approve` nebo `reports:export`. `hasPermission` vynucuje roli i zachované explicitní zákazy. Starší kladné výjimky nemohou překročit osobní rozsah Řidiče/Pracovníka, spravovat přístupy za jinou roli ani povolit zápis Readonly. Personální rozsah je vlastní / přímí podřízení / oprávněná personální agenda; nadřízený nedostává soukromé dokumenty. Podrobná matice, testy a nasazení: [NAN-22](docs/NAN-22-simple-access.md).

## Build

```bash
npm run build
```

Bez správce balíčků lze build ověřit přímo:

```bash
node scripts/build.mjs
```

Výstup vznikne ve složce `dist/`.

## Cloudflare Pages auth

Frontend nevolá Twilio přímo. API vrstva je připravená ve složce `functions/`:

- `POST /api/auth/start`
- `POST /api/auth/verify`
- `POST /api/auth/logout`
- `GET /api/me`
- `GET /api/users`
- `POST /api/users`
- `PATCH /api/users/:id` včetně částečné změny nadřízeného přes `{ "managerId": "USER_ID" }`
- `PATCH /api/users/:id/disable`
- `GET /api/employees/:id/documents`
- `POST /api/employees/:id/documents`
- `GET /api/employees/:id/documents/:documentId`
- `POST /api/employees/documents/import-preview`
- `POST /api/employees/documents/import`
- `GET /api/theme-settings`
- `PATCH /api/theme-settings`
- `GET /api/absence-settings`
- `PATCH /api/absence-settings`
- `GET /api/absence-requests`
- `POST /api/absence-requests`
- `GET /api/absence-requests/:id`
- `POST /api/absence-requests/:id/approve`
- `POST /api/absence-requests/:id/reject`
- `GET /api/absence-requests/pending`
- `POST /api/absence-requests/send-approval-reminders`

Produkční hodnoty patří do Cloudflare Variables / Secrets, ne do GitHubu:

```bash
APP_ENV=production
AUTH_MODE=twilio
AUTH_SESSION_SECRET=...
AUTH_COOKIE_NAME=__Host-smart_odpady_session
APP_BASE_URL=https://smart-odpady.ai
ALLOWED_EMAIL_DOMAIN=kaiserservis.cz
AUTH_USERS_JSON=[{"id":"u1","name":"...","email":"...","phone":"","role":"admin","status":"active","department":"...","position":"...","createdAt":"...","lastLoginAt":null}]
VITE_APP_VERSION=v0.1.0
VITE_APP_BRANCH=main
VITE_APP_COMMIT=abcdef1
VITE_BACKUP_DATE="2026-06-21 22:20"
TWILIO_ACCOUNT_SID=...
TWILIO_AUTH_TOKEN=...
TWILIO_VERIFY_SERVICE_SID=...
TWILIO_MESSAGING_SERVICE_SID=...
TWILIO_KAISER_ACCOUNT_SID=...
TWILIO_KAISER_AUTH_TOKEN=...
TWILIO_KAISER_MESSAGING_SERVICE_SID=...
TWILIO_KAISER_STATUS_CALLBACK_URL=...
TWILIO_KAISER_STATUS_WEBHOOK_TOKEN=...
TWILIO_KAISER_INBOUND_WEBHOOK_TOKEN=...
KSO_SMS_MODE=off
SENDGRID_API_KEY=...
EMAIL_PROVIDER=sendgrid
EMAIL_FROM=sarlota@kaiserservis.cz
EMAIL_REPLY_TO=sarlota@kaiserservis.cz
KSO_EMAIL_FROM=sarlota@kaiserservis.cz
KSO_EMAIL_FROM_NAME=Šarlota Kaiser
KSO_EMAIL_REPLY_TO=sarlota@kaiserservis.cz
KSO_INBOUND_EMAIL_WEBHOOK_TOKEN=...
ABSENCE_APPROVAL_REMINDER_HOURS=24
```

`EMAIL_PROVIDER=sendgrid` je doporučené nastavení. Pokud není vyplněné, backend použije SendGrid automaticky, jakmile existuje `SENDGRID_API_KEY`. Uživatelský odesílatel KSO je pevně `Šarlota Kaiser <sarlota@kaiserservis.cz>` a stejná adresa je i v legacy `EMAIL_FROM` / `EMAIL_REPLY_TO`. Samostatnou výjimkou jsou Pohledávky, které mají ve vlastním nastavení odesílatele `fakturace@kaiserservis.cz`.

V produkci se mock OTP nepovolí na větvi `main`; testovací kód `123456` je pouze pro lokální vývoj nebo neprodukční prostředí s `AUTH_MODE=mock`.

## Centrální přehled notifikací

Modul `Reporty` obsahuje centrální přehled e-mailů a SMS z celé aplikace. Data se načítají pouze přes cloud API:

```text
GET /api/notifications
GET /api/notifications/summary
```

Zdroj pravdy je D1 tabulka `notification_logs`. Frontend žádné e-maily ani SMS neposílá a neobsahuje žádné Twilio, SendGrid ani SMTP tokeny.

## Komunikační infrastruktura KSO / Šarlota

Odchozí e-maily generované KSO se uživatelsky sjednocují na:

```text
Šarlota Kaiser <sarlota@kaiserservis.cz>
Reply-To: sarlota@kaiserservis.cz
```

Technický provider zůstává serverový. `SENDGRID_API_KEY`, Twilio tokeny, inbound webhook tokeny a callback tokeny patří pouze do Cloudflare Variables / Secrets. Frontend je nesmí obsahovat.

Komunikační audit používá D1 migraci:

```text
migrations/0031_create_communication_infrastructure.sql
```

Ta přidává interní vazby `message_id`, `thread_id`, `module_key`, `entity_type`, `entity_id`, `subject_token` a `audit_id`, aby šla odpověď na e-mail od Šarloty bezpečně zařadit zpět do původní entity. Předmět se kvůli tomu nezaplňuje technickým ID; primárně se používají interní hlavičky a backend mapping.

Inbound odpovědi a Twilio callbacky:

```text
GET  /api/communication/status/
POST /api/communication/inbound-email
POST /api/communication/twilio/status-callback
POST /api/communication/twilio/inbound
```

Autopilot u příchozích odpovědí odpověď pouze zařadí, uloží do historie, navrhne další krok a případně vytvoří ruční frontu `Nespárovaná odpověď`. Bez potvrzení člověka nesmí sám odeslat další e-mail, uzavřít právní/finanční/servisní případ ani smazat odpověď.

Twilio pro Kaiser má oddělené serverové proměnné:

```text
TWILIO_KAISER_ACCOUNT_SID=...
TWILIO_KAISER_AUTH_TOKEN=...
TWILIO_KAISER_MESSAGING_SERVICE_SID=...
TWILIO_KAISER_STATUS_CALLBACK_URL=...
TWILIO_KAISER_STATUS_WEBHOOK_TOKEN=...
TWILIO_KAISER_INBOUND_WEBHOOK_TOKEN=...
KSO_SMS_MODE=off|test|live
```

Pokud existují pouze starší `TWILIO_*` proměnné, stavový panel to ukáže jako legacy konfiguraci čekající na oddělení do Kaiser projektu.

## KB ADAA onboarding pro pohledávky

Import pohledávek obsahuje read-only kontrolu připravenosti Account Direct Access API pro Komerční banku:

```text
GET /api/receivables/kb/onboarding
```

Endpoint nevolá banku, nezobrazuje hodnoty secretů, neukládá bankovní transakce a nevytváří platební příkazy. Pouze vrací stav serverových proměnných `KB_ADAA_*`, doporučený další krok a bezpečnostní pojistky pro budoucí read-only probe.

## Cloudflare D1 pro uživatele

Trvalé vytváření a úpravy uživatelů používají Cloudflare D1 přes Pages Function binding:

```text
SMART_ODPADY_DB
```

V Cloudflare Pages nastavte binding v projektu:

Workers & Pages -> Smart odpady / kaiser-control-center -> Settings -> Bindings -> Add -> D1 database.

Jméno bindingu musí být přesně `SMART_ODPADY_DB`.

Databázové migrace jsou v:

```text
migrations/0001_create_users.sql
migrations/0002_add_user_manager.sql
migrations/0003_create_theme_settings.sql
migrations/0004_create_employee_cards.sql
migrations/0005_create_employee_document_files.sql
migrations/0006_create_absence_requests.sql
migrations/0007_create_module_feedback.sql
migrations/0008_absence_approval_workflow.sql
migrations/0009_create_absence_settings.sql
migrations/0010_add_notification_log_details.sql
```

Po vytvoření databáze je potřeba migrace spustit proti D1. Aplikace potom čte výchozí kontakty a změny z D1 slučuje podle `id`; úprava uživatele v admin modulu uloží aktuální verzi uživatele do D1.

Pokud D1 binding v produkci chybí, čtení výchozích uživatelů dál funguje, ale vytvoření nebo úprava uživatele vrátí bezpečnou chybu konfigurace. Aplikace nesmí ukládat provozní uživatele do `localStorage`, `sessionStorage` ani jiné prohlížečové databáze.

## Schvalování Dovolená / Nemoc

### Přehled žádostí

- **Žádosti, které mám schválit** zahrnují jen cizí čekající žádosti, u kterých aktuální nadřízený odpovídá přihlášenému uživateli a API povoluje rozhodnutí. Zbývající oprávněné žádosti jsou v části **Další žádosti, o kterých mohu rozhodnout**.
- **Moje žádosti čekající na schválení** vycházejí z osobního seznamu bez měsíčního filtru. Po kliknutí se otevřou pouze čekající položky. V osobním pohledu na ně vede odkaz **Moje žádosti** v části **Rychlý přehled**. Pokud termín nepřítomnosti uplynul, žádost zůstává otevřená až do skutečné změny stavu.
- V záložce **Žádosti** se otevře osobní měsíční přehled. Rozbalená žádost ukazuje termín, průběh schvalování, aktuálního schvalovatele a týdenní kalendář s možností přejít na další týden a zpět na termín žádosti. **Detail žádosti** se vztahuje k rozbalené položce.
- **Moje schvalování** ukazuje jen vlastní úkoly schvalovatele a upozorní na případné další možnosti rozhodnout. Stav **Nemáte co schvalovat.** je možný i při čekající vlastní dovolené. **Rychlý přehled** zahrnuje všechna období. Na mobilu se stav schvalování zobrazuje před osobními žádostmi.
- V části **Filtry a historie** má filtr **Zobrazit** výchozí volbu **Pouze moje žádosti**. Oprávněný uživatel může zvolit **Žádosti všech zaměstnanců**, případně **Moje žádosti a žádosti podřízených** podle rozsahu přístupu. Přehled zaměstnanců zahrnuje i uzavřené žádosti. Rozhodnutí a zrušení jsou dostupné až po otevření detailu.
- Obě fronty se načítají samostatně. Při dosažení limitu 200 položek je uveden rozsah načtených dat. Při chybě lze použít **Obnovit**.

### Uložení a schvalování

Žádosti z modulu Dovolená / Nemoc se ukládají přes cloud API do D1 tabulky `absence_requests`.

Nastavení měsíčního reportu Dovolená / Nemoc se ukládá přes:

```text
GET /api/absence-settings
PATCH /api/absence-settings
```

Zdroj pravdy je D1 tabulka `absence_settings`. Pokud D1 binding chybí, čtení vrátí výchozí konfigurační hodnoty se stavem `waiting`, ale zápis vrátí bezpečnou konfigurační chybu a nepředstírá trvalé uložení.

Workflow:

- `Dovolená`, `Lékař`, `OČR` a `Náhradní volno` vznikají ve stavu `pending_approval`.
- `Nemoc` vzniká ve stavu `recorded` bez schvalování.
- Schválení a zamítnutí zapisuje stav do `absence_requests` a historii do `absence_approval_history`.
- Notifikace se logují do `notification_logs`.
- E-mail nadřízenému a SMS zaměstnanci se posílají pouze z backendu přes Cloudflare proměnné/secrets.

Hodinové připomínky jsou připravené endpointem:

```text
POST /api/absence-requests/send-approval-reminders
```

Cron je připravený v API vrstvě a čeká na Cloudflare Cron Trigger / naplánované volání endpointu každou hodinu.

## Cloudflare R2 pro dokumenty zaměstnanců

Soubory v kartě zaměstnance používají Cloudflare R2 přes Pages Function binding:

```text
SMART_ODPADY_DOCUMENTS
```

Doporučený bucket:

```text
smart-odpady-documents
```

Metadata dokumentů zůstávají v D1 tabulkách `employee_documents` a `employee_document_files`. Samotné soubory se ukládají do R2 a stahují se přes chráněný endpoint `/api/employees/:id/documents/:documentId`, aby se ověřilo přihlášení a oprávnění. Pokud R2 binding chybí, upload vrátí bezpečnou konfigurační chybu a nepředstírá uložení.

Hromadný import dokumentů z Pinya nepřihlašuje aplikaci do Pinya. Pracuje se soubory, které uživatel z Pinya ručně stáhne nebo exportuje, připraví preview párování podle názvu souboru a uloží jen jednoznačně spárované dokumenty do stejného R2 úložiště.

## Nastavení vzhledu

Modul Nastavení obsahuje box `Vzhled aplikace`. Uložené hodnoty se ukládají přes cloud API do D1 tabulky `theme_settings`.

Theme settings se aplikují pouze na vnitřní modulové stránky přes wrapper `module-theme-scope`. Hlavní stránka HP má wrapper `home-page-fixed-theme` a její karty, grid, badge, logo i hero nejsou řízené nastavením vzhledu.

## Ověření buildu

```bash
npm run preview
```

Náhled používá lokální server nad `dist/`.
