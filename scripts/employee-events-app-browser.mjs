/**
 * Real HP integration with synthetic HTTP fixtures and caller-supplied build assets.
 * The exported function is intentionally self-contained: its .toString() can run
 * in a remote Playwright environment without Node imports or filesystem access.
 * No production site, real account, database, deployment, or external request is used.
 */
export async function runEmployeeEventsAppBrowser(browser, assets, options = {}) {
  const origin = "https://kai25-test.invalid";
  const widths = options.widths || [320, 375, 768, 1440];
  const roles = options.roles || ["management", "dispecer", "pracovnik"];
  const height = options.height || 1000;
  const timeout = options.timeoutMs || 10_000;
  const serverNow = "2026-03-29T22:30:00Z";
  const serverDate = "2026-03-30";
  const nextRolloverAt = "2026-03-30T22:00:00Z";
  const fixedTime = Date.parse(serverNow);
  const cases = [];
  const screenshots = [];
  const allowedRoles = new Set(["management", "dispecer", "pracovnik"]);
  const allowedWidths = new Set([320, 375, 768, 1440]);
  const startedAt = Date.now();
  const csp = "default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; object-src 'none'; base-uri 'self'; frame-src 'self'";

  function assert(condition, message, detail) {
    if (!condition) throw new Error(message + (detail === undefined ? "" : `: ${JSON.stringify(detail)}`));
  }
  assert(widths.length && widths.every(width => allowedWidths.has(width)), "Unsupported viewport list", widths);
  assert(roles.length && roles.every(role => allowedRoles.has(role)), "Unsupported synthetic role list", roles);
  assert(assets && (assets["/"] || assets["/index.html"]), "Actual build index.html is required");
  assert(assets["/src/app.js"], "Actual build src/app.js is required");

  function decodeBody(asset) {
    if (!asset.base64) return asset.body;
    if (globalThis.Buffer) return globalThis.Buffer.from(asset.body, "base64");
    return Uint8Array.from(atob(asset.body), character => character.charCodeAt(0));
  }

  function encodeBase64(bytes) {
    if (globalThis.Buffer) return globalThis.Buffer.from(bytes).toString("base64");
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32768) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    }
    return btoa(binary);
  }

  function fixture(role) {
    const id = `synthetic-kai25-${role}`;
    const scope = `synthetic-kai25-scope-${role}`;
    const self = role === "pracovnik";
    const team = role === "dispecer";
    const peopleScope = self ? "self" : team ? "directReportsAndSelf" : "company";
    const user = { id, name: "KAI25 Syntetický uživatel", email: `${role}@example.test`, role,
      active: true, status: "active", department: "Syntetický provoz", companyId: "synthetic-company",
      managerId: "synthetic-manager", accessScopeVersion: scope };
    const longName = `KAI25 Dlouhé jméno ${"PřílišDlouhéPříjmení".repeat(6)}`;
    const event = (kind, person, displayName, extra = {}) => ({
      id: `${kind}:${person}:${serverDate}`, employeeId: person, displayName, ...extra
    });
    const namedays = [
      event("nameday", id, longName),
      event("nameday", "synthetic-report-1", 'KAI25 <img src="https://injected.invalid/private" onerror="window.__kai25Injected=true">'),
      event("nameday", "synthetic-report-2", "KAI25 Radana Syntetická"),
      event("nameday", "synthetic-report-3", "KAI25 Čtvrtá Testovací"),
      event("nameday", "synthetic-report-4", "KAI25 Pátá Testovací")
    ];
    const ownAnniversary = event("anniversary", id, "KAI25 Moje výročí", { years: 10 });
    const companyAnniversaries = [
      ownAnniversary,
      event("anniversary", "synthetic-report-1", "KAI25 Pětileté výročí", { years: 5 }),
      event("anniversary", "synthetic-report-2", "KAI25 Patnáctileté výročí", { years: 15 }),
      event("anniversary", "synthetic-report-3", "KAI25 Dvacetileté výročí", { years: 20 })
    ];
    const cursor = `synthetic+${role}/page-2=`;
    const category = (items, scopeName, lastPage, dataComplete = true) => ({
      status: lastPage && dataComplete ? "ready" : "partial", scope: scopeName,
      count: items.length, complete: lastPage && dataComplete, dataComplete,
      hasMore: !lastPage, nextCursor: lastPage ? null : cursor, items
    });
    function feed(nextPage = false) {
      const lastPage = self || nextPage;
      return {
        date: serverDate, timeZone: "Europe/Prague", generatedAt: serverNow,
        nextRolloverAt, refreshAfterSeconds: 300, accessScopeVersion: scope,
        hasMore: !lastPage, nextCursor: lastPage ? null : cursor,
        categories: {
          namedays: category(self ? [namedays[0]] : nextPage ? [namedays[1], namedays[4]] : namedays.slice(0, 4), peopleScope, lastPage),
          vacations: category(nextPage
            ? [event("vacation", "synthetic-report-4", "KAI25 Celodenní dovolená", { halfDay: false })]
            : [event("vacation", id, "KAI25 Dovolená Syntetická", { halfDay: self ? true : null })], peopleScope, lastPage, self || nextPage),
          anniversaries: category(self || team ? nextPage ? [] : [ownAnniversary]
            : nextPage ? [] : companyAnniversaries, self || team ? "self" : "company", lastPage)
        }
      };
    }
    return { user, self, team, cursor, peopleScope, feed, longName };
  }

  async function check(record, name, action) {
    try {
      const detail = await action();
      record.checks.push({ name, status: "passed", ...(detail === undefined ? {} : { detail }) });
    } catch (error) {
      record.checks.push({ name, status: "failed", error: error.message });
      throw error;
    }
  }

  async function waitForNode(predicate, message) {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      assert(Date.now() < deadline, message);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  async function capture(page, record, suffix = "hp") {
    if (!options.screenshots) return;
    if (options.screenshotWidths && !options.screenshotWidths.includes(record.width)) return;
    if (options.screenshotRoles && !options.screenshotRoles.includes(record.role)) return;
    const take = async position => {
      const bytes = await page.screenshot({ type: "png", fullPage: true });
      screenshots.push({ name: `kai25-app-${record.role}-${record.width}-${suffix}${position ? `-${position}` : ""}.png`,
        mimeType: "image/png", base64: encodeBase64(bytes) });
    };
    await page.evaluate(() => {
      const section = document.querySelector('[data-employee-events]');
      const elements = new Set([document.scrollingElement]);
      for (let element = section; element; element = element.parentElement) elements.add(element);
      window.__kai25ScreenshotScroll = {
        x: window.scrollX, y: window.scrollY,
        positions: [...elements].filter(Boolean).map(element => ({ element, left: element.scrollLeft, top: element.scrollTop }))
      };
    });
    try {
      await take("");
      if (!await page.locator('[data-employee-events]').count()) return;
      await page.evaluate(() => document.querySelector('[data-employee-events]').scrollIntoView({ block: 'start', behavior: 'instant' }));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await take("events-start");
      if (!await page.locator('.employee-events__card').count()) return;
      await page.evaluate(() => [...document.querySelectorAll('.employee-events__card')].at(-1).scrollIntoView({ block: 'end', behavior: 'instant' }));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await take("events-end");
    } finally {
      await page.evaluate(() => {
        const saved = window.__kai25ScreenshotScroll;
        if (!saved) return;
        for (const { element, left, top } of saved.positions.reverse()) {
          if (element.isConnected) element.scrollTo({ left, top, behavior: 'instant' });
        }
        window.scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' });
        delete window.__kai25ScreenshotScroll;
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
  }

  for (const role of roles) {
    for (const width of widths) {
      const record = { role, width, height, status: "running", checks: [],
        apiRequests: [], missingAssets: [], unexpectedApi: [], rejectedWrites: [], externalBlocked: [],
        runtimeErrors: [], routeErrors: [], consoleErrors: [], loadedScripts: [], loadedStyles: [] };
      const data = fixture(role);
      let context;
      let page;
      let closing = false;
      let holdMe = false;
      let releaseMe = null;
      let meWaiting = false;
      const loadedScripts = new Set();
      const loadedStyles = new Set();
      const eventCount = () => record.apiRequests.filter(request => request.path.startsWith("/api/home/employee-events")).length;
      try {
        context = await browser.newContext({ viewport: { width, height }, timezoneId: "America/Los_Angeles",
          locale: "cs-CZ", deviceScaleFactor: 1, serviceWorkers: "block" });
        await context.addInitScript(({ timestamp }) => {
          // Fix Date only. Real timers/performance remain live for the production guard.
          const NativeDate = Date;
          globalThis.Date = new Proxy(NativeDate, {
            construct(target, args) { return Reflect.construct(target, args.length ? args : [timestamp]); },
            apply() { return new NativeDate(timestamp).toString(); },
            get(target, key) { return key === "now" ? () => timestamp : Reflect.get(target, key); }
          });
          const writes = [];
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            writes.push({ key: String(key), value: String(value) });
            return original.call(this, key, value);
          };
          window.__kai25StorageWrites = writes;
        }, { timestamp: fixedTime });

        await context.route("**/*", async route => {
          const request = route.request();
          const url = new URL(request.url());
          const method = request.method();
          try {
            if (url.origin !== origin) {
              record.externalBlocked.push({ method, url: request.url() });
              await route.abort();
              return;
            }
            if (!["GET", "HEAD"].includes(method)) {
              record.rejectedWrites.push({ method, path: url.pathname });
              await route.fulfill({ status: 405, contentType: "application/json", body: '{"error":"Writes disabled in the HP fixture"}' });
              return;
            }
            if (url.pathname.startsWith("/api/")) {
              record.apiRequests.push({ method, path: url.pathname + url.search });
              let body;
              let status = 200;
              if (url.pathname === "/api/me") {
                if (holdMe) {
                  meWaiting = true;
                  await new Promise(resolve => { releaseMe = resolve; });
                }
                body = { user: data.user, sessionExpiresAt: fixedTime + 4 * 60 * 60_000 };
              } else if (url.pathname === "/api/theme-settings") body = { settings: {}, apiStatus: "ready" };
              else if (url.pathname === "/api/absence-settings") body = { settings: {}, apiStatus: "ready" };
              else if (url.pathname === "/api/sarlota-promo") body = { show: false };
              else if (url.pathname === "/api/module-feedback") body = { feedback: [], apiStatus: "ready" };
              else if (url.pathname === "/api/absence-requests" && url.searchParams.get("mine") === "1") {
                body = { requests: [{ id: "synthetic-own-request", employeeId: data.user.id,
                  type: "vacation", status: "pending_approval", dateFrom: "2026-04-10", dateTo: "2026-04-10" }], apiStatus: "ready" };
              } else if (url.pathname === "/api/absence-requests/pending" && !data.self) {
                body = { requests: [{ id: "synthetic-pending-request", employeeId: "synthetic-report-1",
                  status: "pending_approval", canApprove: true }], apiStatus: "ready" };
              } else if (url.pathname === `/api/employees/${data.user.id}/documents`) {
                body = { documents: [{ id: "synthetic-document", name: "Syntetické školení", type: "Školení", expiresAt: "2026-04-15" }], apiStatus: "ready" };
              } else if (url.pathname === `/api/employees/${data.user.id}/medical-exam`) {
                body = { medicalExam: { employeeId: data.user.id, nextExamDate: "2026-04-20", status: "ok" }, apiStatus: "ready" };
              } else if (url.pathname === "/api/home/employee-events") {
                const cursor = url.searchParams.get("cursor");
                if (cursor && cursor !== data.cursor) {
                  status = 409;
                  body = { error: "Synthetic cursor expired", code: "cursor_scope_changed" };
                } else body = data.feed(Boolean(cursor));
              } else {
                record.unexpectedApi.push({ method, path: url.pathname + url.search });
                status = 501;
                body = { error: "Endpoint is outside the explicit HP fixture" };
              }
              await route.fulfill({ status, contentType: "application/json", headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) });
              return;
            }
            const asset = assets[url.pathname] || (url.pathname === "/" ? assets["/index.html"] : null);
            if (!asset) {
              record.missingAssets.push({ path: url.pathname, type: request.resourceType() });
              await route.fulfill({ status: 404, contentType: "text/plain", body: "Asset missing from the isolated fixture" });
              return;
            }
            if (url.pathname.endsWith(".js")) loadedScripts.add(url.pathname);
            if (url.pathname.endsWith(".css")) loadedStyles.add(url.pathname);
            await route.fulfill({ status: 200, contentType: asset.contentType || "application/octet-stream",
              headers: { "Cache-Control": "no-store", "Content-Security-Policy": csp },
              body: method === "HEAD" ? "" : decodeBody(asset) });
          } catch (error) {
            if (!closing) record.routeErrors.push({ path: url.pathname, error: error.message });
            try { await route.abort(); } catch { /* The context may already be closing. */ }
          }
        });

        page = await context.newPage();
        page.setDefaultTimeout(timeout);
        page.on("pageerror", error => record.runtimeErrors.push(error.message));
        page.on("console", message => {
          if (message.type() === "error") record.consoleErrors.push(message.text().slice(0, 700));
        });
        await page.goto(origin + "/", { waitUntil: "domcontentloaded", timeout });
        await page.waitForFunction(() => document.querySelector('#app > main.ui-system-v2[data-ui-module="dashboard"]')
          && document.querySelector('[data-employee-events]')?.getAttribute('aria-busy') === 'false'
          && document.querySelector('#employee-events-namedays-list li'));
        await page.waitForFunction(() => document.querySelector('[data-employee-home-summary]')?.getAttribute('aria-busy') === 'false');
        await page.waitForLoadState("networkidle", { timeout });
        await page.evaluate(() => document.fonts.ready);

        await check(record, "actual homePage integration and role scope", async () => {
          const structure = await page.evaluate(() => {
            const shell = document.querySelector('#app > main.ui-system-v2[data-ui-module="dashboard"]');
            const launcher = shell?.querySelector('.module-launcher');
            const summary = launcher?.querySelector('[data-employee-home-summary]');
            const events = launcher?.querySelector('[data-employee-events]');
            const modules = launcher?.querySelector('#module-launcher-title');
            return {
              shell: Boolean(shell), launcher: Boolean(launcher), summary: Boolean(summary), events: Boolean(events), modules: Boolean(modules),
              order: Boolean(summary && events && modules && (summary.compareDocumentPosition(events) & Node.DOCUMENT_POSITION_FOLLOWING)
                && (events.compareDocumentPosition(modules) & Node.DOCUMENT_POSITION_FOLLOWING)),
              sidebar: Boolean(shell?.querySelector('.ui-pilot-sidebar')), mobileHeader: Boolean(document.querySelector('.mobile-header')),
              title: document.title, route: location.pathname
            };
          });
          assert(loadedScripts.has("/src/app.js") && loadedScripts.has("/src/components/EmployeeEvents.js"), "Actual app entrypoint and component must load", [...loadedScripts]);
          assert(structure.shell && structure.launcher && structure.summary && structure.events && structure.modules && structure.order,
            "Aktuality must be inside the actual HP between Můj přehled and Moduly", structure);
          assert(structure.route === "/" && structure.title.includes("Moduly"), "The production router must select HP", structure);
          assert((await page.locator('[data-employee-home-own]').innerText()).includes("1 čeká"), "KAI-23 summary must still work");
          const eventsText = await page.locator('[data-employee-events]').innerText();
          const subtitle = data.self ? "Moje dnešní aktuality" : data.team ? "Dnes v mém týmu" : "Dnes ve firmě";
          assert(eventsText.includes(subtitle), "Scope heading follows the authorized server result", subtitle);
          assert(await page.locator('.employee-events__card').count() === 3, "All three authorized categories are present");
          const anniversary = await page.locator('.employee-events__card--anniversaries').innerText();
          if (data.team || data.self) {
            assert(anniversary.includes("Moje výročí") && anniversary.includes("KAI25 Moje výročí"), "Non-HR roles must see only their own anniversary");
            assert(!anniversary.includes("Pětileté výročí") && !anniversary.includes("Dvacetileté výročí"), "Other employment lengths cannot enter a self card");
          }
          if (data.self) assert(!eventsText.includes("Čtvrtá Testovací") && !eventsText.includes("Pátá Testovací"), "Self scope cannot display coworkers");
          return structure;
        });

        await check(record, "responsive HP and component geometry", async () => {
          const geometry = await page.evaluate(() => {
            const box = element => {
              const rect = element.getBoundingClientRect();
              return { left: rect.left, right: rect.right, width: rect.width, height: rect.height,
                client: element.clientWidth, scroll: element.scrollWidth };
            };
            const section = document.querySelector('[data-employee-events]');
            const grid = section.querySelector('.employee-events__grid');
            const longName = section.querySelector('.employee-events__name');
            const shell = document.querySelector('#app > main.ui-system-v2');
            return {
              viewport: innerWidth, document: document.documentElement.scrollWidth, shell: box(shell), section: box(section),
              gridColumns: getComputedStyle(grid).gridTemplateColumns.split(/\s+/).length,
              cards: [...section.querySelectorAll('.employee-events__card')].map(box),
              buttons: [...section.querySelectorAll('button')].map(button => ({ id: button.id, ...box(button) })),
              longName: { ...box(longName), lineHeight: Number.parseFloat(getComputedStyle(longName).lineHeight),
                wrap: getComputedStyle(longName).overflowWrap },
              requestedFont: getComputedStyle(section).fontFamily,
              loadedFontFaces: [...document.fonts].map(face => ({ family: face.family, status: face.status }))
            };
          });
          assert(geometry.gridColumns === (width <= 680 ? 1 : width <= 1050 ? 2 : 3), "Unexpected responsive grid", geometry);
          assert(geometry.document <= width + 1, "The full HP document must not overflow horizontally", geometry);
          assert(geometry.shell.scroll <= geometry.shell.client + 1, "The actual mobile/desktop shell must not conceal horizontal overflow", geometry.shell);
          assert(geometry.section.scroll <= geometry.section.client + 1, "Aktuality must fit inside the launcher", geometry.section);
          for (const card of geometry.cards) {
            assert(card.left >= -1 && card.right <= width + 1 && card.scroll <= card.client + 1, "Card content must wrap inside its visible bounds", card);
          }
          for (const button of geometry.buttons) assert(button.width >= 44 && button.height >= 44, "Event actions must retain 44px targets", button);
          assert(geometry.longName.wrap === "anywhere" && geometry.longName.height > geometry.longName.lineHeight,
            "Long names must wrap rather than clip", geometry.longName);
          record.geometry = geometry;
          return { columns: geometry.gridColumns, documentWidth: geometry.document, launcherWidth: geometry.section.width };
        });

        await check(record, "Prague server day and safe event content", async () => {
          const deviceDay = await page.evaluate(() => [new Date().getFullYear(), String(new Date().getMonth() + 1).padStart(2, '0'), String(new Date().getDate()).padStart(2, '0')].join('-'));
          assert(deviceDay === "2026-03-29", "The device must run in the American timezone", deviceDay);
          assert(await page.locator('.employee-events__date time').getAttribute('datetime') === serverDate, "HP must display the server's Prague date");
          assert((await page.locator('.employee-events__date').innerText()).includes("30. března 2026"), "The Prague date must remain Czech and date-only");
          assert(await page.locator('[data-employee-events] img').count() === 0, "Untrusted names cannot create HTML images");
          assert(await page.evaluate(() => window.__kai25Injected) === undefined, "An injected name cannot run JavaScript");
          if (!data.self) {
            assert((await page.locator('.employee-events__card--vacations').innerText()).includes("část dne není upřesněna"), "Unknown duration must stay explicit");
            assert(await page.locator('.employee-events__card--namedays .employee-events__notice').count() === 0,
              "Paging alone cannot produce a missing-data warning");
          }
        });

        await capture(page, record);

        await check(record, "keyboard expansion and refresh focus in the real renderer", async () => {
          if (!data.self) {
            const toggle = page.locator('#employee-events-namedays-toggle');
            assert(await page.locator('#employee-events-namedays-list li').count() === 3, "Only three preview names should be shown");
            assert(await toggle.getAttribute('aria-expanded') === 'false', "The preview must start collapsed");
            assert(await toggle.innerText() === 'Zobrazit načtené (4)', "An unfinished traversal cannot claim all results");
            await toggle.focus();
            await page.keyboard.press('Enter');
            await page.waitForFunction(() => document.querySelector('#employee-events-namedays-toggle')?.getAttribute('aria-expanded') === 'true');
            assert(await page.locator('#employee-events-namedays-list li').count() === 4, "Keyboard expansion must reveal the fourth loaded person");
            assert(await page.evaluate(() => document.activeElement.id) === 'employee-events-namedays-toggle', "Expansion must preserve keyboard focus");
          } else {
            assert(await page.locator('#employee-events-namedays-toggle').count() === 0, "A single own event needs no expansion control");
          }
          await page.locator('#employee-events-refresh').focus();
          const response = page.waitForResponse(item => item.url() === `${origin}/api/home/employee-events`);
          await page.keyboard.press('Enter');
          await response;
          await page.waitForFunction(() => document.querySelector('#employee-events-refresh')?.getAttribute('aria-disabled') === 'false');
          assert(await page.evaluate(() => document.activeElement.id) === 'employee-events-refresh', "Refresh must preserve keyboard focus through app.render()");
          if (!data.self) {
            assert(await page.locator('#employee-events-namedays-toggle').getAttribute('aria-expanded') === 'true', "A same-day refresh must retain expansion");
            assert(await page.locator('#employee-events-namedays-list li').count() === 4, "Expanded names must remain visible after refresh");
          }
        });

        await check(record, "real paging and category data quality", async () => {
          if (data.self) {
            assert(await page.locator('#employee-events-more').count() === 0, "A complete self scope cannot request extra pages");
            assert(await page.locator('#employee-events-namedays-list li').count() === 1, "Only the current employee's nameday is visible");
            return { scope: "self", pagination: "not needed" };
          }
          const response = page.waitForResponse(item => new URL(item.url()).pathname === '/api/home/employee-events'
            && new URL(item.url()).searchParams.get('cursor') === data.cursor);
          await page.locator('#employee-events-more').click();
          await response;
          await page.waitForFunction(() => document.querySelectorAll('#employee-events-namedays-list li').length === 5);
          assert(await page.locator('#employee-events-more').count() === 0, "The last page must finish the traversal");
          assert(await page.locator('#employee-events-vacations-list li').count() === 2, "Paging must merge vacations as well as namedays");
          assert(await page.locator('.employee-events__card--namedays .employee-events__count').innerText() === '5', "Confirmed count must be deduplicated and final");
          assert(await page.locator('.employee-events__card--namedays .employee-events__notice').count() === 0, "Clean data must finish ready");
          assert(await page.locator('.employee-events__card--vacations .employee-events__notice').count() === 1, "Earlier quality gaps must survive the final page");
          assert(await page.evaluate(() => document.activeElement.id) === 'employee-events-refresh', "Finishing pagination must retain a useful focus target");
          if (data.team) assert(await page.locator('#employee-events-anniversaries-list li').count() === 1, "Paging cannot broaden team anniversaries");
          assert(await page.evaluate(() => {
            const shell = document.querySelector('#app > main.ui-system-v2');
            return document.documentElement.scrollWidth <= innerWidth + 1 && shell.scrollWidth <= shell.clientWidth + 1;
          }), "Expanded paged results cannot overflow the real HP");
        });

        if (options.guardChecks !== false) {
          await check(record, "actual session guard clears offline data and verifies before resume", async () => {
            const before = eventCount();
            holdMe = true;
            await context.setOffline(true);
            await page.locator('#session-guard').waitFor({ state: 'visible' });
            await page.waitForFunction(() => document.querySelectorAll('[data-employee-events] .employee-events__name').length === 0);
            assert(await page.evaluate(() => document.querySelector('#app').inert) === true, "The real session guard must lock the app");
            assert(await page.locator('.employee-events__date time').count() === 0, "Offline DOM cannot retain the previous personal day snapshot");
            const verification = page.waitForRequest(request => new URL(request.url()).pathname === '/api/me');
            await context.setOffline(false);
            await verification;
            await waitForNode(() => meWaiting && Boolean(releaseMe), "The /api/me response must remain controllably pending");
            assert(eventCount() === before, "No employee-event request may run before /api/me succeeds", record.apiRequests);
            assert(await page.locator('[data-employee-events] .employee-events__name').count() === 0, "Names must stay absent during verification");
            holdMe = false;
            releaseMe();
            releaseMe = null;
            await page.locator('#session-guard').waitFor({ state: 'hidden' });
            await page.locator('[data-employee-events] .employee-events__name').first().waitFor({ state: 'visible' });
            assert(eventCount() === before + 1, "Successful resume must deduplicate feed refresh", record.apiRequests);
          });
        }

        await check(record, "no external traffic, unexpected API, writes, runtime errors or event persistence", async () => {
          const storage = await page.evaluate(() => ({
            local: { ...localStorage }, session: { ...sessionStorage }, writes: window.__kai25StorageWrites || [],
            caches: typeof caches === 'undefined' ? [] : null
          }));
          if (storage.caches === null) storage.caches = await page.evaluate(() => caches.keys());
          const stored = JSON.stringify(storage);
          assert(!stored.includes("synthetic-kai25") && !stored.includes("KAI25 Dlouhé jméno")
            && !stored.includes("KAI25 Radana") && !stored.includes("KAI25 Moje výročí"), "Personal event data cannot enter browser storage", storage);
          assert(storage.caches.length === 0, "The HP cannot create a persistent personal-data cache", storage.caches);
          assert(record.unexpectedApi.length === 0, "Only explicit synthetic HP endpoints are allowed", record.unexpectedApi);
          assert(record.missingAssets.length === 0, "Actual application assets must not be silently replaced", record.missingAssets);
          assert(record.rejectedWrites.length === 0, "Viewing HP must not attempt a mutation", record.rejectedWrites);
          assert(record.routeErrors.length === 0, "Fixture request fulfillment must succeed", record.routeErrors);
          assert(record.runtimeErrors.length === 0, "The actual app must not produce uncaught runtime errors", record.runtimeErrors);
          const renderErrors = record.consoleErrors.filter(error => error.includes("smart_odpady_render_failed"));
          assert(renderErrors.length === 0, "Production app.render() must complete", renderErrors);
          // Google Fonts may be blocked before a request by CSP. Any intercepted
          // external resource is still aborted; never allow it through for screenshots.
          assert(record.externalBlocked.every(request => /^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(request.url)),
            "Unexpected external request attempted", record.externalBlocked);
          record.storage = { localKeys: Object.keys(storage.local), sessionKeys: Object.keys(storage.session), cacheKeys: storage.caches };
        });
        record.status = "passed";
      } catch (error) {
        record.status = "failed";
        record.error = error.message;
        if (page) {
          try {
            record.failureDom = await page.evaluate(() => ({ title: document.title, body: document.body.innerText.slice(0, 3500),
              appInert: document.querySelector('#app')?.inert, route: location.pathname,
              guard: document.querySelector('[data-session-message]')?.textContent }));
            await capture(page, record, "failure");
          } catch (diagnosticError) { record.diagnosticError = diagnosticError.message; }
        }
      } finally {
        closing = true;
        releaseMe?.();
        record.loadedScripts = [...loadedScripts];
        record.loadedStyles = [...loadedStyles];
        await context?.close();
        cases.push(record);
      }
      if (record.status === "failed" && options.stopOnFailure !== false) break;
    }
    if (cases.at(-1)?.status === "failed" && options.stopOnFailure !== false) break;
  }
  return {
    scope: "Actual application HP, router, renderer, styles and session guard with synthetic HTTP fixtures; not production/backend E2E",
    productionVerified: false, deployed: false, externalTrafficAllowed: false,
    fontPolicy: "Only caller-supplied local assets. External Google Fonts are blocked; layout uses fallback fonts unless a local face exists.",
    deviceTimeZone: "America/Los_Angeles", serverTimeZone: "Europe/Prague", serverDate,
    plannedCases: roles.length * widths.length, completedCases: cases.length,
    passed: cases.length === roles.length * widths.length && cases.every(record => record.status === "passed"),
    durationMs: Date.now() - startedAt, cases, screenshots
  };
}
