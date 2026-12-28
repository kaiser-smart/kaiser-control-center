// Static production build with scoped synthetic API fixtures; no production traffic or data.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { validateUserManager } from "../functions/_lib/user-access.js";

const require = createRequire(import.meta.url);
const { webkit, chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const root = path.resolve(import.meta.dirname, "..", "dist");
const output = path.resolve(process.env.PWA_TEST_OUTPUT || path.join(import.meta.dirname, "../output/simple-access-browser"));
await mkdir(output, { recursive: true });
const mime = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" };
const server = createServer(async (req, res) => {
  let filename = path.resolve(root, `.${new URL(req.url, "http://localhost").pathname}`);
  if (!filename.startsWith(`${root}${path.sep}`) && filename !== root) { res.writeHead(400); res.end(); return; }
  if (!path.extname(filename)) filename = path.join(filename, "index.html");
  let content;
  try { content = await readFile(filename); } catch { filename = path.join(root, "index.html"); content = await readFile(filename); }
  res.writeHead(200, { "Content-Type": mime[path.extname(filename)] || "application/octet-stream" });
  res.end(content);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const roles = ["admin", "management", "kancelar", "garazmistr", "dispecer", "ridic", "pracovnik", "readonly"];
const companyRoles = new Set(["admin", "management", "kancelar"]);
const supervisorRoles = new Set(["garazmistr", "dispecer"]);
const approvalRoles = new Set(["admin", "management", "kancelar", "garazmistr", "dispecer"]);
const viewportWidths = [320, 375, 430, 768, 1024, 1440];
const ownCardId = "stable-person-card";
const foreignCardId = "stable-peer-card";
const baseEmployee = {
  id: ownCardId, userId: "test-person", firstName: "Testovací", lastName: "Zaměstnanec", name: "Testovací Zaměstnanec", role: "ridic",
  hasLogin: true, isHrOnly: false,
  email: "test@example.test", phone: "", employmentStatus: "active", position: "Řidič", department: "Provoz", managerId: "test-manager", managerName: "Testovací vedoucí",
  address: "SOUKROMÁ ADRESA", startDate: "2025-01-01", employmentType: "Hlavní pracovní poměr", workload: 1, weeklyHours: 40,
  vacationEntitlementDays: 20, vacationUsedDays: 5, vacationPendingDays: 1, vacationRemainingDays: 14,
  currentAbsenceStatus: "v práci", sickDaysCurrentYear: 0, lastAbsenceDate: "", internalNote: "SOUKROMÁ POZNÁMKA"
};
let browser;
const results = [];
const uiChecks = [];

async function selectEmployeeTab(page, tabId) {
  const tab = page.locator(`.employee-detail-tabs [data-employee-detail-tab="${tabId}"]`);
  if (await tab.isVisible()) {
    await tab.click();
  } else {
    const label = await tab.innerText();
    await page.locator('.employee-card .mobile-section-select select').selectOption({ label: label.trim() });
  }
  assert.equal(await page.locator('[data-employee-detail-active-tab]').getAttribute('data-employee-detail-active-tab'), tabId);
}

async function assertOwnCardLoadsOnce(page, apiRequests, requestStart, requestedId) {
  await page.locator("#employee-card-title").waitFor();
  await page.waitForLoadState("networkidle");
  assert.equal(new URL(page.url()).pathname, "/zamestnanci/" + requestedId);
  assert.equal(await page.locator("#employee-card-title").innerText(), "Testovací Zaměstnanec");
  const cardPath = "/api/employees/" + requestedId;
  const cardRequests = apiRequests.slice(requestStart).filter(url => url.startsWith("/api/employees/"));
  for (const section of ["", "/vacation-balance", "/absence", "/work-history", "/documents", "/medical-exam"]) {
    assert.equal(cardRequests.filter(url => url === cardPath + section).length, 1, "linked own card loads each section once: " + cardPath + section);
  }
  assert.equal(cardRequests.length, 6, "opening an own card must not fetch another employee's card or retry a matching alias");
  await selectEmployeeTab(page, "work");
  await selectEmployeeTab(page, "overview");
  await page.waitForLoadState("networkidle");
  assert.deepEqual(apiRequests.slice(requestStart).filter(url => url.startsWith("/api/employees/")), cardRequests, "rendering the linked card's tabs does not refetch the already authorized card");
}

async function openAccessUserEditor(page, userId) {
  const edit = page.locator(`[data-access-edit-user="${userId}"]`);
  if (!await edit.isVisible()) {
    const row = page.locator("[data-access-user-row]").filter({ has: edit });
    await row.locator('.mobile-record-toggle button[aria-expanded="false"]').click();
  }
  await edit.click();
  const form = page.locator("[data-access-user-form]");
  await form.waitFor({ state: "visible" });
  assert.equal(await form.getAttribute("data-user-id"), userId);
  await page.waitForFunction(id => {
    const form = document.querySelector("[data-access-user-form]");
    return form?.dataset.userId === id && form.contains(document.activeElement) && document.activeElement?.name === "name";
  }, userId);
  assert.equal(await form.getByLabel("Jméno", { exact: true }).evaluate(input => input === document.activeElement), true, "editing a user focuses the opened form");
  return form;
}

async function assertAccessDraft(form, expected) {
  assert.equal(await form.getByLabel("Jméno", { exact: true }).inputValue(), expected.name, "entered name survives the failed save");
  assert.equal(await form.getByRole("combobox", { name: "Pracovní role", exact: true }).inputValue(), expected.role, "selected role survives the failed save");
  assert.equal(await form.getByRole("combobox", { name: "Přímý nadřízený", exact: true }).inputValue(), expected.managerId, "selected manager survives the failed save");
}

async function assertUsersPageEndsWithContent(page) {
  if (page.viewportSize().width <= 900) return;
  const layout = await page.locator('main[data-ui-module="users"]').evaluate(shell => {
    const box = shell.getBoundingClientRect();
    const css = getComputedStyle(shell);
    const content = [...shell.children].filter(node => !node.matches(".ui-pilot-sidebar") && getComputedStyle(node).position !== "fixed" && node.getClientRects().length);
    const contentBottom = Math.max(...content.map(node => node.getBoundingClientRect().bottom));
    return { gap: box.bottom - contentBottom, allowance: Math.max(parseFloat(css.paddingBottom), parseFloat(css.minHeight) - (contentBottom - box.top)) };
  });
  assert.ok(layout.gap <= layout.allowance + 1, `users page must end after its content without empty grid rows: ${JSON.stringify(layout)}`);
}

async function assertUsersTableFits(page) {
  if (page.viewportSize().width <= 720) return;
  await page.waitForLoadState("networkidle");
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished.catch(() => {})));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const layout = await page.locator("[data-access-users-panel] .users-table-wrap").evaluate(wrap => {
    const box = node => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, overflow: node.scrollWidth - node.clientWidth };
    };
    const isNativeSelect = node => node instanceof HTMLSelectElement && !node.multiple && node.size <= 1 && getComputedStyle(node).appearance !== "none";
    const cellBox = node => {
      const nativeSelect = [...node.querySelectorAll("select")].some(isNativeSelect);
      const textRects = [];
      if (nativeSelect) {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode;
          if (!text.textContent.trim() || text.parentElement.closest("select") || getComputedStyle(text.parentElement).visibility === "hidden") continue;
          const range = document.createRange();
          range.selectNodeContents(text);
          for (const rect of range.getClientRects()) if (rect.width && rect.height) textRects.push({ left: rect.left, right: rect.right });
        }
      }
      const label = nativeSelect ? node.querySelector(".manager-cell") : null;
      const fieldLabel = getComputedStyle(node, "::before");
      return {
        label: node.dataset.label, ...box(node), nativeSelect, nativeLabel: label ? box(label) : null, textRects,
        display: getComputedStyle(node).display,
        fieldLabel: fieldLabel.content.replace(/^["']|["']$/g, ""),
        fieldLabelVisible: fieldLabel.display !== "none" && fieldLabel.visibility !== "hidden",
        controls: [...node.querySelectorAll(".manager-cell, .manager-select")].map(child => {
          const css = getComputedStyle(child);
          return {
            selector: child.className, ...box(child),
            widthStyle: css.width, minWidth: css.minWidth, maxWidth: css.maxWidth,
            boxSizing: css.boxSizing, display: css.display, columns: css.gridTemplateColumns,
            paddingLeft: css.paddingLeft, paddingRight: css.paddingRight, whiteSpace: css.whiteSpace
          };
        })
      };
    };
    const table = wrap.querySelector(".users-table");
    const rows = [...table.querySelectorAll("[data-access-user-row]")].filter(row => !row.hidden);
    const textContext = document.createElement("canvas").getContext("2d");
    return {
      viewport: innerWidth, wrap: box(wrap), scrollLeft: wrap.scrollLeft,
      records: innerWidth <= 1200, tableDisplay: getComputedStyle(table).display,
      editable: Boolean(document.querySelector("[data-access-user-form]")),
      headers: [...table.querySelectorAll("thead th")].map(node => ({ label: node.textContent.trim(), ...box(node) })),
      rows: rows.map(row => [...row.querySelectorAll("td[data-label]")].map(cellBox)),
      recordBoxes: rows.map(row => ({ ...box(row), actions: [...row.querySelectorAll(".users-actions > button")]
        .map(button => button.hasAttribute("data-access-edit-user") ? "edit" : button.matches("[data-access-enable-user], [data-access-disable-user]") ? "status" : "unknown") })),
      hiddenRows: [...table.querySelectorAll("tbody > tr[hidden]")].map(box),
      controls: rows.flatMap(row => [...row.querySelectorAll(".users-actions > button, .manager-select, .access-status")])
        .map(node => {
          const css = getComputedStyle(node);
          const selectedText = node instanceof HTMLSelectElement ? node.selectedOptions[0]?.label.trim() || "" : null;
          if (selectedText !== null) textContext.font = css.font || `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
          return {
            ...box(node), nativeSelect: isNativeSelect(node), cell: box(node.closest("td")),
            interactive: node.matches("button, select"), visibility: css.visibility,
            selectedText, font: css.font,
            selectedTextWidth: selectedText === null ? null : textContext.measureText(selectedText).width + Math.max(0, selectedText.length - 1) * (parseFloat(css.letterSpacing) || 0),
            availableTextWidth: node.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
          };
        })
    };
  });
  try {
    const columns = ["Jméno", "Kontakt", "Role", "Nadřízený", "Stav", "Poslední přihlášení", "Akce"];
    assert.ok(layout.wrap.left >= -2 && layout.wrap.right <= layout.viewport + 2, "users table wrapper fits the viewport");
    assert.ok(layout.wrap.overflow <= 2 && Math.abs(layout.scrollLeft) <= 2, "all user columns fit without horizontal scrolling");
    assert.deepEqual(layout.headers.map(cell => cell.label), columns);
    if (layout.records) {
      assert.equal(layout.tableDisplay, "block", "tablet users use readable records instead of seven narrow columns");
      assert.ok(layout.rows.length > 0, "tablet record checks exercise populated users");
      for (const [index, cells] of layout.rows.entries()) {
        const record = layout.recordBoxes[index];
        assert.deepEqual(record.actions, layout.editable ? ["edit", "status"] : [], "each record preserves authorized edit and account-status actions");
        for (const [fieldIndex, cell] of cells.entries()) {
          assert.equal(cell.display, "grid", "tablet fields retain their label and value layout");
          assert.equal(cell.fieldLabel, cell.label, "every tablet field has its visible data label");
          assert.equal(cell.fieldLabelVisible, true);
          assert.ok(cell.top >= record.top - 2 && cell.bottom <= record.bottom + 2 && (!fieldIndex || cell.top >= cells[fieldIndex - 1].bottom - 2),
            `all seven record fields remain visible without overlap: ${JSON.stringify({ record, cell })}`);
        }
      }
      for (const row of layout.hiddenRows) assert.equal(row.height, 0, "record styles preserve hidden search rows");
    }
    for (const cells of [...(layout.records ? [] : [layout.headers]), ...layout.rows]) {
      assert.deepEqual(cells.map(cell => cell.label), columns, "all seven user columns remain present");
      for (const cell of cells) {
        assert.ok(cell.width > 0 && cell.height > 0 && cell.left >= layout.wrap.left - 2 && cell.right <= layout.wrap.right + 2,
          `user column remains visible inside the wrapper: ${JSON.stringify(cell)}`);
        if (cell.nativeSelect) {
          // WebKit propagates clipped native selected text into ancestor scrollWidth.
          // Check the rendered label/select bounds and other visible text instead.
          if (cell.nativeLabel) assert.ok(cell.nativeLabel.left >= cell.left - 2 && cell.nativeLabel.right <= cell.right + 2,
            `native select label fits its cell: ${JSON.stringify(cell)}`);
          for (const text of cell.textRects) assert.ok(text.left >= cell.left - 2 && text.right <= cell.right + 2,
            `text outside the native control fits its cell: ${JSON.stringify(cell)}`);
        } else {
          assert.ok(cell.overflow <= 2, `user column content wraps inside its cell: ${JSON.stringify(cell)}`);
        }
      }
    }
    for (const control of layout.controls) {
      assert.ok(control.width > 0 && control.height > 0 && control.visibility === "visible" && control.left >= control.cell.left - 2 && control.right <= control.cell.right + 2 && (control.nativeSelect || control.overflow <= 2),
        `user status and controls fit their own column: ${JSON.stringify(control)}`);
      if (layout.records && control.interactive) assert.ok(control.width >= 44 && control.height >= 44, "tablet record actions retain 44px touch targets");
      if (layout.records && control.selectedText !== null) assert.ok(control.selectedTextWidth <= control.availableTextWidth,
        `the full selected manager is readable without opening its popup: ${JSON.stringify(control)}`);
    }
  } catch (error) {
    const diagnostic = await page.locator("[data-access-users-panel] .users-table-wrap").evaluate(wrap => {
      const properties = ["display", "width", "minWidth", "maxWidth", "boxSizing", "gridTemplateColumns", "overflowX", "paddingLeft", "paddingRight", "marginLeft", "marginRight", "appearance", "whiteSpace", "textOverflow"];
      const measure = node => {
        const rect = node.getBoundingClientRect();
        const css = getComputedStyle(node);
        return { tag: node.tagName, className: node.className, left: rect.left, right: rect.right, width: rect.width, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
          computed: Object.fromEntries(properties.map(property => [property, css[property]])) };
      };
      return { stylesheets: [...document.styleSheets].map(sheet => sheet.href), managers: [...wrap.querySelectorAll('td[data-label="Nadřízený"]')]
        .map(cell => ({ cell: measure(cell), children: [...cell.querySelectorAll(".manager-cell, .manager-select")].map(measure) })) };
    });
    const name = `users-table-geometry-${process.env.BROWSER_ENGINE || "webkit"}-${page.viewportSize().width}`;
    await writeFile(path.join(output, `${name}.json`), JSON.stringify({ layout, diagnostic }, null, 2));
    await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true });
    throw error;
  }
}

async function assertEmployeeEditorFooterFits(page) {
  if (page.viewportSize().width > 760) return;
  const layout = await page.locator("[data-employee-card-form]").evaluate(form => {
    const box = node => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    };
    const left = form.getBoundingClientRect().left + form.clientLeft;
    return {
      viewport: { left, right: left + form.clientWidth },
      footer: box(form.querySelector(".employee-editor__footer")),
      input: box(form.querySelector('[name="firstName"]')),
      buttons: [...form.querySelectorAll(".employee-editor__footer > button")].map(box)
    };
  });
  for (const edge of ["left", "right"]) {
    assert.ok(Math.abs(layout.footer[edge] - layout.viewport[edge]) <= 2,
      `mobile employee footer covers the form scroll viewport, excluding native scrollbar/border: ${JSON.stringify(layout)}`);
    assert.equal(layout.buttons.length, 2);
    for (const button of layout.buttons) {
      assert.ok(Math.abs(button[edge] - layout.input[edge]) <= 2,
        `mobile employee actions align with the input edges: ${JSON.stringify(layout)}`);
    }
  }
}

async function assertEmployeeTabKeyboardState(page, tabId) {
  const tablist = page.getByRole("tablist", { name: "Detail zaměstnance" });
  const selected = tablist.getByRole("tab", { selected: true });
  const panel = page.getByRole("tabpanel");
  assert.equal(await selected.count(), 1, "exactly one employee section is selected");
  assert.equal(await selected.getAttribute("data-employee-detail-tab"), tabId);
  assert.equal(await panel.getAttribute("data-employee-detail-active-tab"), tabId);
  assert.equal(await selected.getAttribute("aria-controls"), await panel.getAttribute("id"));
  assert.equal(await panel.getAttribute("aria-labelledby"), await selected.getAttribute("id"));
  assert.equal(await tablist.locator('[tabindex="0"]').count(), 1, "tab navigation has one keyboard entry point");
  assert.equal(await selected.evaluate(button => button === document.activeElement), true, "focus follows the selected section after rendering");
}

try {
  browser = process.env.BROWSER_ENGINE === "chromium"
    ? await chromium.launch({ headless: true, timeout: 20000, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
    : await webkit.launch({ headless: true, timeout: 20000, ...(process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE } : {}) });

  for (const role of roles) {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    const forbiddenPrivateRequests = [];
    const apiRequests = [];
    const writes = [];
    const rejectedWrites = [];
    const employeeWrites = [];
    const extraCards = new Map();
    let rejectAccessWrites = false;
    page.on("pageerror", error => errors.push(error.message));
    let actorOverrides = {};
    const actor = () => ({ id: "test-person", name: "Testovací Zaměstnanec", email: "test@example.test", role, department: "Provoz", status: "active", active: true, accessScopeVersion: "scope-1", ...actorOverrides });
    let directory = [actor(), { id: "test-report", name: "Přímý podřízený", role: "ridic", email: "report@example.test", managerId: "test-person", active: true, status: "active", lastLoginAt: "2026-12-14T08:42:00.000Z", permissions: [{ moduleId: "absence", action: "export", allowed: false }, { moduleId: "fleet", action: "view", allowed: true }], allowedModules: ["vehicle-tracking"], deniedModules: ["fleet"] }, { id: "test-manager", name: "Testovací vedoucí", email: "manager@example.test", role: "management", active: true, status: "active" }];
    const employeeUserId = id => id === ownCardId ? "test-person" : id === foreignCardId ? "test-peer" : id;
    const canSee = id => employeeUserId(id) === "test-person" || companyRoles.has(role) || (supervisorRoles.has(role) && employeeUserId(id) === "test-report");
    const hasPrivate = id => employeeUserId(id) === "test-person" || companyRoles.has(role);
    const card = requestedId => {
      const userId = employeeUserId(requestedId);
      return {
        ...baseEmployee, id: userId === "test-person" ? ownCardId : userId === "test-peer" ? foreignCardId : userId, userId,
        name: userId === "test-person" ? "Testovací Zaměstnanec" : userId === "test-report" ? "Přímý podřízený" : "Jiný zaměstnanec",
        firstName: userId === "test-person" ? "Testovací" : "Přímý", lastName: userId === "test-person" ? "Zaměstnanec" : "podřízený", role: userId === "test-person" ? role : "ridic",
        managerId: userId === "test-report" ? "test-person" : "test-manager",
        access: { scope: hasPrivate(userId) ? "private" : "team", canViewDocuments: hasPrivate(userId), canViewPrivateDetails: hasPrivate(userId), canEdit: companyRoles.has(role), canManageAccess: role === "admin", canViewMedicalExam: userId === "test-person" || ["admin", "management"].includes(role), canEditMedicalExam: ["admin", "management"].includes(role) },
        ...extraCards.get(requestedId)
      };
    };
    const ownRequest = { id: "own-request", managerName: "Vedoucí A", employeeId: "test-person", employeeName: "Testovací Zaměstnanec", type: "vacation", status: "pending_approval", dateFrom: "2026-12-20", dateTo: "2026-12-20", daysCount: 1, createdAt: "2026-12-14T08:00:00Z", accessScope: "self", canApprove: false, canCancel: role !== "readonly" };
    const teamRequest = { ...ownRequest, id: "team-request", employeeId: "test-report", employeeName: "Přímý podřízený", managerId: "test-person", managerName: "Testovací Zaměstnanec", accessScope: companyRoles.has(role) ? "company" : "team", canApprove: approvalRoles.has(role), canCancel: false };
    let emptyAssignmentExample = null;
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      apiRequests.push(url.pathname);
      let status = 200;
      let body = { apiStatus: "ready", settings: {}, items: [], requests: [], users: [], messages: [], show: false };
      if (url.pathname === "/api/me") body = { user: actor() };
      else if (url.pathname === "/api/employees") body = { employees: ["test-person", "test-report", "test-peer", ...extraCards.keys()].filter(canSee).map(card), apiStatus: "ready" };
      else if (url.pathname === "/api/absence-requests/own-request") body = { request: ownRequest };
      else if (url.pathname === "/api/absence-requests/team-request" && approvalRoles.has(role)) body = { request: teamRequest };
      else if (url.pathname === "/api/absence-requests/pending") body = { requests: !emptyAssignmentExample && approvalRoles.has(role) ? [teamRequest] : [], apiStatus: "ready" };
      else if (url.pathname === "/api/absence-requests" && emptyAssignmentExample) {
        const own = { ...ownRequest, ...emptyAssignmentExample };
        const closed = { ...teamRequest, ...emptyAssignmentExample, status: "rejected", canApprove: false };
        body = { requests: url.searchParams.get("mine") === "1" ? [own] : [closed, own], apiStatus: "ready" };
      }
      else if (url.pathname === "/api/absence-requests") body = { requests: url.searchParams.get("mine") === "1" || !approvalRoles.has(role) ? [ownRequest] : [ownRequest, teamRequest], apiStatus: "ready" };
      else if (url.pathname === "/api/users") body = { users: directory, apiStatus: "ready" };
      else if (url.pathname.startsWith("/api/users/") && request.method() === "PATCH") {
        assert.equal(role, "admin", "only administrator may send an access mutation");
        const userId = decodeURIComponent(url.pathname.split("/").at(-1));
        const payload = request.postDataJSON();
        if (rejectAccessWrites) {
          rejectedWrites.push(payload);
          status = 503;
          body = { error: "Syntetická chyba uložení pro browser test.", apiStatus: "unavailable" };
          // A completed failed request must precede the deliberate retry. Keep it
          // outside the existing 400 ms mobile guard against accidental repeat taps.
          await new Promise(resolve => setTimeout(resolve, 500));
        } else {
          try {
            const validated = validateUserManager(payload, directory, userId, actor());
            writes.push(payload);
            directory = directory.map(item => item.id === userId ? { ...item, ...validated } : item);
            body = { user: directory.find(item => item.id === userId), apiStatus: "ready" };
          } catch (error) {
            assert.equal(error.status, 400);
            rejectedWrites.push(payload);
            status = error.status;
            body = { error: error.message };
            await new Promise(resolve => setTimeout(resolve, 500));
          }
        }
      } else if (url.pathname.startsWith("/api/employees/")) {
        const [, , , id, section] = url.pathname.split("/");
        if (!canSee(id)) { status = 403; body = { error: "Nemáte oprávnění." }; }
        else if (["documents", "work-history", "medical-exam"].includes(section) && !hasPrivate(id)) {
          forbiddenPrivateRequests.push(url.pathname);
          status = 403; body = { error: "Soukromá část není dostupná." };
        } else if (!section && request.method() === "PATCH") {
          const payload = request.postDataJSON();
          if (payload.managerId) assert.ok(directory.some(item => item.id === payload.managerId), "employee manager mutation must refer to a login identity");
          const existing = card(id);
          const accessChanged = ["role", "managerId", "managerName"].some(key => Object.hasOwn(payload, key)
            && String(payload[key] || "") !== String(existing[key] || ""));
          if (role !== "admin" && accessChanged) {
            status = 403; body = { error: "Přístupy a nadřízené spravuje pouze Admin." };
          } else {
            const next = { ...existing, ...payload };
            const manager = directory.find(item => item.id === next.managerId);
            const normalized = { ...next, managerName: manager?.name || "" };
            const saved = accessChanged ? validateUserManager(normalized, directory, id, actor()) : normalized;
            employeeWrites.push({ id, payload });
            extraCards.set(id, { ...extraCards.get(id), ...payload, managerId: saved.managerId, managerName: saved.managerName });
            body = { employee: card(id), apiStatus: "ready" };
          }
        } else if (!section) body = { employee: card(id), apiStatus: "ready" };
        else if (section === "documents") body = { documents: [{ id: "doc", name: "Moje školení", type: "Školení", expiresAt: "2026-12-20", fileUrl: `/api/employees/${id}/documents/doc` }], uploadStatus: "ready", apiStatus: "ready" };
        else if (section === "medical-exam") body = { medicalExam: { employeeId: id, category: "driver_ii", dateOfBirth: "1988-05-12", lastExamDate: "2025-05-12", nextExamDate: "2029-05-12", status: "ok", notificationEnabled: true }, apiStatus: "ready" };
        else if (section === "vacation-balance") body = { vacationRemainingDays: 14, vacationPendingDays: 1 };
        else if (section === "absence") body = { items: employeeUserId(id) === "test-person" ? [ownRequest] : [teamRequest], history: [] };
        else if (section === "work-history") body = { items: [] };
      }
      return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    });

    if (role === "admin") {
      const importedId = "test-imported-profile";
      const importMetadata = {
        sourceFile: "synthetic-employees.xlsx", sourceSheet: "Employees", sourceRow: 7,
        excelName: "Importovaná testovací karta", importedAt: "2026-01-01T08:00:00Z", updatedAt: "2026-01-02T08:00:00Z"
      };
      const importedProfile = {
        workCenter: "Testovací středisko", dailyShiftHours: 8, fte: 1, hourlyRate: 0,
        pensionContribution: 0, transportContribution: 0, otherBonus: 0, cost: 0, childrenCount: 0,
        ...importMetadata
      };
      for (const width of [375, 1440]) {
        extraCards.set(importedId, {
          userId: importedId, hasLogin: false, isHrOnly: true, role: "pracovnik", managerId: "", managerName: "",
          firstName: "Importovaná", lastName: "testovací karta", hrProfileApiStatus: "ready", hrProfile: importedProfile
        });
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${origin}/zamestnanci/${importedId}`);
        await page.locator("#employee-card-title").waitFor();
        await page.waitForLoadState("networkidle");
        const open = page.locator(".employee-card-header__actions [data-employee-edit-open]");
        const close = page.locator(".employee-editor__header [data-employee-edit-close]");
        const form = page.locator("[data-employee-card-form]");
        const modal = page.locator("[data-unsaved-modal-root]");
        const before = employeeWrites.length;
        await open.click();
        assert.equal(await form.locator('[name="hrProfile.workCenter"]').inputValue(), importedProfile.workCenter);
        for (const key of Object.keys(importMetadata)) assert.equal(await form.locator(`[name="hrProfile.${key}"]`).count(), 0, "import metadata has no editable input");
        await close.click();
        assert.equal(await modal.count(), 0, "an untouched imported employee closes without an unsaved-changes dialog");
        await form.waitFor({ state: "detached" });
        assert.equal(employeeWrites.length, before, "closing an untouched employee performs no write");
        for (const workCenter of ["Upravené testovací středisko", ""]) {
          await open.click();
          await form.locator('[name="hrProfile.workCenter"]').fill(workCenter);
          await close.click();
          await modal.waitFor({ state: "visible" });
          assert.equal(await form.locator('[name="hrProfile.workCenter"]').inputValue(), workCenter, "the unsaved draft keeps edits, including an explicit empty value");
          const beforeSave = employeeWrites.length;
          if (workCenter) await page.screenshot({ path: path.join(output, `admin-imported-unsaved-${width}.png`), fullPage: false });
          await modal.locator('[data-unsaved-action="save"]').click();
          await form.waitFor({ state: "detached" });
          await modal.waitFor({ state: "detached" });
          assert.equal(employeeWrites.length, beforeSave + 1);
          const saved = employeeWrites.at(-1);
          assert.equal(saved.id, importedId);
          assert.equal(saved.payload.hrProfile.workCenter, workCenter, "editing and clearing a visible field both reach the API");
          assert.deepEqual(Object.fromEntries(Object.keys(importMetadata).map(key => [key, saved.payload.hrProfile[key]])), importMetadata, "saving visible fields preserves every hidden import metadata value");
          await page.reload();
          await page.locator("#employee-card-title").waitFor();
          await page.waitForLoadState("networkidle");
          await open.click();
          assert.equal(await form.locator('[name="hrProfile.workCenter"]').inputValue(), workCenter, "API readback retains the saved value, including clearing");
          await close.click();
          await form.waitFor({ state: "detached" });
          assert.equal(await modal.count(), 0, "the saved imported employee reopens and closes cleanly");
        }
        uiChecks.push({ role, width, scenario: "Imported employee pristine close; edits and explicit clearing remain guarded and preserve hidden metadata through save/readback", status: "passed" });
      }
      extraCards.delete(importedId);
    }

    for (const width of viewportWidths) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(origin);
      await page.locator("[data-module-search]").waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator("[data-employee-home-summary]").count(), 1);
      assert.equal(await page.locator("[data-employee-home-approvals]").count(), approvalRoles.has(role) ? 1 : 0);
      assert.match(await page.locator("[data-employee-home-own]").innerText(), /1 čeká/);
      if (["ridic", "pracovnik"].includes(role)) {
        assert.equal(await page.locator('[data-launcher-additional="dashboard"], [data-launcher-additional="fleet"], [data-launcher-additional="vehicle-tracking"]').count(), 0, "personal roles cannot enter company modules");
        assert.equal(await page.locator('[data-launcher-additional="feedback"]').getAttribute("href"), "/pripominky", "personal roles can open their own feedback");
        const reportLinks = await page.locator(".user-bar__report").evaluateAll(links => links.map(link => new URL(link.href).pathname));
        assert.ok(reportLinks.length > 0 && reportLinks.every(href => href === "/opravit"), "personal roles retain the own-report entry point");
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `HP overflow ${role} ${width}`);
      await page.locator("[data-module-search]").fill("zamestnanci");
      assert.equal(await page.locator('[data-global-search-results] a[href="/zamestnanci"]').count(), 1);
      assert.equal(await page.locator("[data-launcher-module]:visible").count(), 0);
      await page.locator("[data-module-search]").fill("nic-takoveho");
      assert.equal(await page.locator("[data-global-search-results] a").count(), 0);
      await page.locator("[data-module-search]").fill("");
      assert.equal(await page.locator("[data-launcher-module]:visible").count(), ["admin", "management"].includes(role) ? 3 : 2);
      if (role === "admin" || role === "pracovnik") await page.screenshot({ path: path.join(output, `${role}-launcher-${width}.png`) });
      if (width === 375) {
        const requestStart = apiRequests.length;
        const ownCardLink = page.locator("[data-employee-home-deadlines]");
        assert.equal(await ownCardLink.getAttribute("href"), "/zamestnanci/test-person");
        await ownCardLink.click();
        await assertOwnCardLoadsOnce(page, apiRequests, requestStart, "test-person");
        uiChecks.push({ role, width, scenario: "HP own-card click resolves a distinct stable employee ID through its verified user alias without repeated loads", status: "passed" });
        await page.goto(origin);
        await page.locator("[data-module-search]").waitFor();
        await page.waitForLoadState("networkidle");
      }
      await page.locator('[data-launcher-module][href="/zamestnanci"]').click();
      await page.locator(".absence-table--employees").waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator("main[data-ui-module]").getAttribute("data-ui-module"), "employees");
      assert.equal(await page.locator(".absence-tabs").count(), 0);
      const expectedPeople = companyRoles.has(role) ? 3 : supervisorRoles.has(role) ? 2 : 1;
      assert.equal(await page.locator(".absence-table--employees tbody tr").count(), expectedPeople);
      assert.equal(await page.locator("[data-employee-add-open]").count(), companyRoles.has(role) ? 1 : 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `List overflow ${role} ${width}`);
      await page.locator('.absence-table--employees a[href="/zamestnanci/' + ownCardId + '"]').first().click();
      await page.locator("#employee-card-title").waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(new URL(page.url()).pathname, "/zamestnanci/" + ownCardId);
      await selectEmployeeTab(page, "documents");
      assert.equal(await page.locator("[data-employee-detail-active-tab]").getAttribute("data-employee-detail-active-tab"), "documents");
      const documentDetail = page.locator('.employee-detail-tab-content .mobile-record-toggle button[aria-expanded="false"]:visible').first();
      if (await documentDetail.count()) await documentDetail.click();
      assert.match(await page.locator(".employee-detail-tab-content").innerText(), /Moje školení/);
      assert.equal(await page.locator("[data-employee-document-upload-toggle]").count(), companyRoles.has(role) ? 1 : 0);
      await selectEmployeeTab(page, "medical");
      assert.equal(await page.locator("[data-employee-medical-exam-edit]").count() > 0, ["admin", "management"].includes(role));
      await selectEmployeeTab(page, "overview");
      if (role === "admin" && width === 1440) {
        await page.getByRole("tab", { name: "Přehled", exact: true }).focus();
        await assertEmployeeTabKeyboardState(page, "overview");
        for (const [key, tabId] of [["ArrowRight", "work"], ["End", "sensitive"], ["Home", "overview"], ["ArrowLeft", "sensitive"], ["ArrowRight", "overview"]]) {
          await page.keyboard.press(key);
          await assertEmployeeTabKeyboardState(page, tabId);
        }
        uiChecks.push({ role, width, scenario: "Employee tabs: ARIA relationships, arrows, Home/End, wrap and focus", status: "passed" });
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `Card overflow ${role} ${width}`);
      if (companyRoles.has(role)) {
        await page.locator(".employee-card-header__actions [data-employee-edit-open]").click();
        assert.equal(await page.locator('[data-employee-card-form] [name="role"]').isDisabled(), role !== "admin");
        assert.equal(await page.locator('[data-employee-card-form] [name="managerId"]').isDisabled(), role !== "admin");
        assert.equal(await page.locator('[data-employee-card-form] [name="department"]').isDisabled(), role !== "admin");
        await assertEmployeeEditorFooterFits(page);
        if (role === "admin" && width === 375) await page.screenshot({ path: path.join(output, "employee-editor-375.png") });
        await page.locator(".employee-editor__header [data-employee-edit-close]").click();
      }
      if (role === "admin") await page.screenshot({ path: path.join(output, `employee-card-${width}.png`) });
      await page.locator('.employee-card-header__actions a[href="/zamestnanci"]').click();
      await page.locator(".absence-table--employees").waitFor();
      await page.goto(`${origin}/dovolena-nemoc/zamestnanci/test-person?source=old#detail`);
      await page.locator("#employee-card-title").waitFor();
      assert.equal(new URL(page.url()).pathname, "/zamestnanci/test-person");
      assert.equal(new URL(page.url()).search, "?source=old");
      assert.equal(new URL(page.url()).hash, "#detail");
      await page.goto(`${origin}/dovolena-nemoc/zamestnanci`);
      await page.locator(".absence-table--employees").waitFor();
      assert.equal(new URL(page.url()).pathname, "/zamestnanci");
      await page.goto(`${origin}/dovolena-nemoc`);
      await page.locator(".absence-tabs").waitFor({ state: "attached" });
      assert.equal(await page.locator('.absence-tabs a[href*="zamestnanci"]').count(), 0);
      assert.equal(await page.locator("main[data-ui-module]").getAttribute("data-ui-module"), "absence");
      if (role === "admin" || (width === 375 && ["dispecer", "pracovnik", "readonly"].includes(role))) {
        await page.goto(`${origin}/dovolena-nemoc/moje-zadosti`);
        const mine = page.locator('[data-absence-queue="own"]');
        const assigned = page.locator('[data-absence-queue="assigned"]');
        await mine.locator('[data-count="1"]').waitFor();
        await page.locator('[data-absence-list="own"]').waitFor({ state: "attached" });
        if (approvalRoles.has(role)) await assigned.waitFor({ state: "attached" });
        assert.equal(await assigned.count(), approvalRoles.has(role) ? 1 : 0);
        if (approvalRoles.has(role)) await assigned.locator('[data-count="1"]').waitFor();
        assert.equal(await page.locator(".absence-detail-panel").count(), 0, "no automatic selection");
        assert.equal(await page.locator('[data-absence-list="own"]').count(), 1);
        assert.equal(await page.locator('[data-absence-list] a[href*="team-request"]').count(), 0);
        const scope = page.locator('[data-absence-scope]');
        const canSwitch = companyRoles.has(role) || supervisorRoles.has(role);
        assert.equal(await scope.count(), canSwitch ? 1 : 0);
        assert.match(await mine.innerText(), /Moje žádosti/);
        assert.match(await mine.innerText(), /1 čeká/);
        if (approvalRoles.has(role)) assert.match(await page.locator(".leave-approvals").innerText(), /Moje schvalování/);
        if (approvalRoles.has(role)) assert.match(await assigned.innerText(), /Žádosti, které mám schválit/);
        assert.doesNotMatch(await page.locator('[data-absence-list]').textContent(), /tým/i);
        if (canSwitch) {
          assert.equal(await scope.inputValue(), "own");
          assert.equal(await scope.locator('option:checked').textContent(), "Pouze moje žádosti");
          assert.equal(await scope.locator('[value="employees"]').textContent(),
            companyRoles.has(role) ? "Žádosti všech zaměstnanců" : "Moje žádosti a žádosti podřízených");
        }
        await mine.click();
        await page.locator('[data-absence-list="waiting"] .absence-decision').waitFor();
        assert.match(await page.locator(".absence-decision").innerText(), /Schvaluje Vedoucí A/);
        assert.equal(await page.locator("[data-absence-approve], [data-absence-reject-toggle]").count(), 0);
        assert.equal(await page.locator("[data-absence-open]").count(), 1, "one detail action, including on mobile");
        assert.ok(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".absence-table-wrap, .absence-inbox, .absence-panel")].every(el => el.scrollWidth <= el.clientWidth + 1)), `absence overflow ${role} ${width}`);
        if (role === "admin") await page.screenshot({ path: path.join(output, `absence-inbox-${width}.png`) });
        await page.locator("[data-absence-open]").click();
        await page.locator(".absence-detail-panel").waitFor();
        assert.equal(await page.locator("[data-absence-approve], [data-absence-reject-toggle]").count(), 0, "never offer self-approval");
        await page.locator('[data-absence-detail=""]').click();
        await page.locator('[data-absence-list="waiting"]').waitFor();
        assert.equal(await page.locator(".absence-detail-panel").count(), 0);
        if (approvalRoles.has(role)) {
          await assigned.click();
          await page.locator('[data-absence-list="assigned"] [data-absence-open]').click();
          await page.locator('[data-absence-approve="team-request"]').waitFor();
          await page.locator('[data-absence-reject-toggle="team-request"]').click();
          await page.locator("[data-absence-reject-reason]").waitFor();
          await page.locator("[data-absence-reject-cancel]").click();
          assert.equal(await page.locator("[data-absence-reject-reason]").count(), 0);
        }
        uiChecks.push({ role, width, scenario: "Separate own, assigned and team queues, explicit detail, no self-approval", status: "passed" });
        if (role === "admin") {
          // A colleague's rejection must not look like the viewer's own status.
          emptyAssignmentExample = {
            dateFrom: "2027-01-05", dateTo: "2027-01-06", daysCount: 2, createdAt: "2027-01-04T09:24:00Z"
          };
          await page.goto(origin + "/dovolena-nemoc/moje-zadosti");
          await assigned.locator('[data-count="0"]').waitFor();
          await mine.locator('[data-count="1"]').waitFor();
          assert.match(await assigned.innerText(), /Nemáte co schvalovat/);
          const personalList = page.locator('[data-absence-list="own"]');
          const month = personalList.locator('input[name="month"]');
          if (await month.inputValue() !== "2027-01") {
            assert.equal(await personalList.locator(".leave-request").count(), 0);
            await month.evaluate(input => {
              input.value = "2027-01";
              input.dispatchEvent(new Event("change", { bubbles: true }));
            });
          }
          await personalList.locator(".leave-request").waitFor();
          assert.match(await personalList.innerText(), /Schvaluje Vedoucí A/);
          assert.doesNotMatch(await personalList.innerText(), /Zamítnuto|Přímý podřízený/i);
          assert.equal(await personalList.locator("[data-absence-open]").count(), 1);
          assert.equal(await page.locator(".absence-detail-panel").count(), 0);
          assert.ok(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".leave-main, .leave-request, .leave-side, .leave-week, .leave-overview, .absence-panel, .absence-table-wrap")].every(el => el.scrollWidth <= el.clientWidth + 1)), `personal list overflow ${width}`);
          const days = personalList.locator(".leave-days");
          assert.equal(await days.locator("time").first().getAttribute("datetime"), "2027-01-04");
          assert.equal(await days.locator("time").last().getAttribute("datetime"), "2027-01-10");
          assert.equal(await days.locator("time").count(), 7);
          assert.deepEqual(await days.locator(".is-selected time").evaluateAll(items => items.map(el => el.dateTime)),
            [emptyAssignmentExample.dateFrom, emptyAssignmentExample.dateTo]);
          assert.equal(await page.locator('.leave-overview [data-count="0"]').count(), 1);
          await page.screenshot({ path: path.join(output, `absence-my-requests-${width}.png`), fullPage: true });
          await page.locator('[data-week-step="1"]').click();
          assert.equal(await days.locator(".is-selected").count(), 0);
          await page.locator('[data-week-step="0"]').click();
          assert.equal(await days.locator(".is-selected").count(), 2);
          await personalList.locator("[data-request-toggle]").click();
          assert.equal(await personalList.locator("[data-absence-open]").count(), 0);
          await personalList.locator("[data-request-toggle]").click();
          assert.equal(await personalList.locator("[data-absence-open]").count(), 1);
          if (width === 1440) {
            await page.locator(".leave-bell").click();
            await page.locator("#leave-alerts:popover-open").waitFor();
            await page.keyboard.press("Escape");
            await page.locator(".leave-profile").click();
            await page.locator("#leave-account:popover-open").waitFor();
            await page.keyboard.press("Escape");
          }
          await page.locator(".leave-filters:not([open]) summary").click();
          await scope.selectOption("employees");
          const companyList = page.locator('[data-absence-list="team"]');
          await companyList.locator('[href*="team-request"]').waitFor();
          assert.match(await companyList.innerText(), /Zamítnuto/i);
          assert.equal(await companyList.locator("[data-absence-open]").count(), 2);
          assert.equal(await page.locator(".absence-detail-panel").count(), 0);
          assert.equal(await companyList.locator("h2").innerText(), "Žádosti všech zaměstnanců");
          await scope.selectOption("own");
          await personalList.locator("[data-absence-open]").waitFor();
          assert.equal(await personalList.locator('[href*="team-request"]').count(), 0);
          emptyAssignmentExample = null;
          uiChecks.push({ role, width, scenario: "No assigned approvals, one personal pending request and a colleague's rejection only in the company view", status: "passed" });
        }
      }
      results.push({ role, width, status: "passed" });
    }

    const directOwnStart = apiRequests.length;
    await page.goto(origin + "/zamestnanci/" + ownCardId);
    await assertOwnCardLoadsOnce(page, apiRequests, directOwnStart, ownCardId);
    uiChecks.push({ role, width: page.viewportSize().width, scenario: "Direct stable own-card ID opens the same linked card without repeated loads", status: "passed" });

    if (supervisorRoles.has(role)) {
      await page.goto(`${origin}/zamestnanci/test-report`);
      await page.locator("#employee-card-title").waitFor();
      await page.waitForLoadState("networkidle");
      for (const tab of ["documents", "history", "medical", "sensitive"]) assert.equal(await page.locator(`.employee-detail-tabs [data-employee-detail-tab="${tab}"]`).count(), 0);
      assert.doesNotMatch(await page.locator(".employee-card").innerText(), /Nemoc tento rok|SOUKROMÁ/);
      await selectEmployeeTab(page, "work");
      assert.doesNotMatch(await page.locator(".employee-detail-tab-content").innerText(), /Typ pracovního vztahu|SOUKROMÁ/);
      assert.deepEqual(forbiddenPrivateRequests, [], "limited supervisor card must not even fetch private sections");
    }
    if (["ridic", "pracovnik", "readonly"].includes(role)) {
      for (const foreignId of ["test-peer", foreignCardId]) {
        const requestStart = apiRequests.length;
        const deniedPath = "/api/employees/" + foreignId;
        const deniedResponse = page.waitForResponse(response => new URL(response.url()).pathname === deniedPath);
        await page.goto(origin + "/zamestnanci/" + foreignId);
        assert.equal((await deniedResponse).status(), 403, "a foreign user alias and stable card ID both remain forbidden");
        await page.waitForLoadState("networkidle");
        assert.equal(await page.locator("#employee-card-title").count(), 0);
        assert.doesNotMatch(await page.locator("main").first().innerText(), /SOUKROMÁ|Jiný zaměstnanec/);
        assert.deepEqual(apiRequests.slice(requestStart).filter(url => url.startsWith("/api/employees/")), [deniedPath], "a rejected card must not retry or load private sections");
      }
      uiChecks.push({ role, width: page.viewportSize().width, scenario: "Foreign user alias and stable employee ID return 403 without private requests or retries", status: "passed" });
    }
    if (["ridic", "pracovnik"].includes(role)) {
      const requestStart = apiRequests.length;
      await page.goto(`${origin}/dovolena-nemoc/pravidla-automatizace`);
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator(".module-rules-panel, .module-event-log").count(), 0);
      if (role === "ridic") {
        await page.goto(`${origin}/hlaseni-ridicu`);
        await page.locator(".driver-reports-page").waitFor();
        await page.waitForLoadState("networkidle");
        assert.equal(await page.locator('[data-driver-report-tab="rules"], [data-driver-report-tab="settings"], .module-event-log').count(), 0);
        assert.equal(await page.locator('[data-driver-report-tab="reports"]').count(), 1);
      }
      assert.equal(apiRequests.slice(requestStart).some(url => /\/api\/modules\/.+\/(rules|automation-runs)/.test(url)), false, "personal modules must not request shared rules or audit data");
    }
    if (companyRoles.has(role)) {
      await page.goto(`${origin}/uzivatele`);
      await page.locator("#users-title").waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator("[data-access-user-form]").count(), role === "admin" ? 1 : 0);
      assert.equal(await page.locator("[data-access-manager-select]").count() > 0, role === "admin");
      assert.equal(await page.locator("[data-access-enable-user], [data-access-disable-user]").count() > 0, role === "admin");
      assert.equal(await page.locator(".access-permissions-table, [data-access-role-form]").count(), 0);
      await assertUsersPageEndsWithContent(page);
      await assertUsersTableFits(page);
      if (role === "admin") {
        directory.push(
          { id: "legacy-cycle-a", name: "Historický cyklus A", email: "cycle-a@example.invalid", role: "management", active: true, status: "active", managerId: "legacy-cycle-b", managerName: "Historický cyklus B", permissions: [{ moduleId: "absence", action: "export", allowed: false }], modules: ["employees", "absence"], allowedModules: ["fleet"], deniedModules: ["vehicle-tracking"] },
          { id: "legacy-cycle-b", name: "Historický cyklus B", email: "cycle-b@example.invalid", role: "management", active: true, status: "active", managerId: "legacy-cycle-a", managerName: "Historický cyklus A" },
          { id: "legacy-nonlead", name: "Historický nevedoucí nadřízený", email: "nonlead@example.invalid", role: "pracovnik", active: true, status: "active", managerId: "test-report", managerName: "Přímý podřízený" }
        );
        for (const width of viewportWidths) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`${origin}/uzivatele`);
          await page.locator("#users-title").waitFor();
          await page.waitForLoadState("networkidle");
          let form = await openAccessUserEditor(page, "test-report");
          assert.equal(await form.locator('[name="managerId"] option[value="test-report"]').count(), 0, "personal roles cannot be assigned as supervisor");
          assert.match(await form.locator(".access-role-summary").innerText(), /Uvidí[\s\S]*Může[\s\S]*Schvaluje/);

          if (width === 375) {
            const roleField = form.getByRole("combobox", { name: "Pracovní role", exact: true });
            const initialSummary = await form.locator(".access-role-summary").innerText();
            await roleField.selectOption("dispecer");
            assert.notEqual(await form.locator(".access-role-summary").innerText(), initialSummary, "role summary changes with the selection");
            assert.match(await form.locator(".access-role-summary").innerText(), /Plánovat trasy/);
            assert.equal(await roleField.evaluate(input => input === document.activeElement), true, "role selection keeps keyboard focus after rendering");
            await roleField.selectOption("pracovnik");
            assert.match(await form.locator(".access-role-summary").innerText(), /Podat vlastní žádost/);
            assert.equal(await roleField.evaluate(input => input === document.activeElement), true);

            const draft = { name: "Testovací pracovník po úpravě", role: "pracovnik", managerId: "test-manager" };
            await form.getByLabel("Jméno", { exact: true }).fill(draft.name);
            await form.getByRole("combobox", { name: "Přímý nadřízený", exact: true }).selectOption(draft.managerId);
            await form.getByLabel("E-mail", { exact: true }).fill("");
            await form.getByLabel("Telefon", { exact: true }).fill("");
            const writeCount = writes.length;
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("alert").filter({ hasText: "Vyplňte alespoň e-mail nebo telefon." }).waitFor();
            await assertAccessDraft(form, draft);
            assert.equal(await form.getByLabel("E-mail", { exact: true }).inputValue(), "");
            assert.equal(await form.getByLabel("E-mail", { exact: true }).evaluate(input => input === document.activeElement), true);
            assert.equal(writes.length, writeCount, "client validation must not submit an invalid user");
            assert.equal(rejectedWrites.length, 0);

            await form.getByLabel("E-mail", { exact: true }).fill("report@example.test");
            const savedDirectoryUser = structuredClone(directory.find(item => item.id === "test-report"));
            rejectAccessWrites = true;
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("alert").filter({ hasText: "Změny se teď nepodařilo uložit." }).waitFor();
            await assertAccessDraft(form, draft);
            assert.equal(await form.getByLabel("E-mail", { exact: true }).inputValue(), "report@example.test");
            assert.equal(rejectedWrites.length, 1, "the failure scenario reached the synthetic API");
            assert.equal(writes.length, writeCount);
            assert.deepEqual(directory.find(item => item.id === "test-report"), savedDirectoryUser, "a failed save leaves the synthetic authoritative directory unchanged");

            rejectAccessWrites = false;
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("status").filter({ hasText: "Změny byly uloženy." }).waitFor();
            assert.equal(writes.length, writeCount + 1);
            assert.equal(writes.at(-1).name, draft.name);
            assert.equal(writes.at(-1).role, draft.role);
            assert.equal(writes.at(-1).managerId, draft.managerId);
            assert.ok(writes.at(-1).permissions.some(permission => permission.allowed === false));
            assert.equal(writes.at(-1).permissions.some(permission => permission.allowed === true), false);
            assert.deepEqual(writes.at(-1).allowedModules, []);
            assert.deepEqual(writes.at(-1).deniedModules, ["fleet"]);
            uiChecks.push({ role, width, scenario: "Open editor from mobile row, live role summary and focus, preserve draft on validation and HTTP 503, retry save with restrictions", status: "passed" });
            form = await openAccessUserEditor(page, "test-report");
          }

          if (width === 375 || width === 1440) {
            const legacyId = width === 375 ? "legacy-cycle-a" : "legacy-nonlead";
            const baseline = structuredClone(directory.find(item => item.id === legacyId));
            form = await openAccessUserEditor(page, legacyId);
            const contacts = { name: `Kontaktní úprava ${legacyId}`, email: `${legacyId}-updated@example.invalid`, phone: "+420777000123" };
            await form.getByLabel("Jméno", { exact: true }).fill(contacts.name);
            await form.getByLabel("E-mail", { exact: true }).fill(contacts.email);
            await form.getByLabel("Telefon", { exact: true }).fill(contacts.phone);
            const writeCount = writes.length;
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("status").filter({ hasText: "Změny byly uloženy." }).waitFor();
            assert.equal(writes.length, writeCount + 1);
            assert.deepEqual(writes.at(-1), contacts, "contact save sends no identity, hierarchy or access fields");
            assert.deepEqual(directory.find(item => item.id === legacyId), { ...baseline, ...contacts }, "legacy hierarchy and every stored restriction remain unchanged");
            await page.goto(`${origin}/uzivatele`);
            await page.locator("#users-title").waitFor();
            await page.waitForLoadState("networkidle");
            form = await openAccessUserEditor(page, legacyId);
            for (const [label, value] of [["Jméno", contacts.name], ["E-mail", contacts.email], ["Telefon", contacts.phone]]) {
              assert.equal(await form.getByLabel(label, { exact: true }).inputValue(), value, "contact values survive a reload from the authoritative directory");
            }
            assert.equal(await form.getByRole("combobox", { name: "Přímý nadřízený", exact: true }).inputValue(), baseline.managerId);
            uiChecks.push({ role, width, scenario: "Contact-only PATCH preserves existing invalid hierarchy and restrictions after reload", status: "passed" });
            for (const active of [false, true]) {
              const payload = { active, status: active ? "active" : "disabled" };
              const toggle = page.locator(`[data-access-${active ? "enable" : "disable"}-user="${legacyId}"]`);
              if (!await toggle.isVisible()) {
                const row = page.locator("[data-access-user-row]").filter({ has: toggle });
                await row.locator('.mobile-record-toggle button[aria-expanded="false"]').click();
              }
              const statusWriteCount = writes.length;
              await toggle.click();
              await form.getByRole("status").filter({ hasText: "Stav uživatele byl uložen." }).waitFor();
              assert.equal(writes.length, statusWriteCount + 1);
              assert.deepEqual(writes.at(-1), payload, "dedicated status toggle sends only active/status");
              assert.deepEqual(directory.find(item => item.id === legacyId), { ...baseline, ...contacts, ...payload }, "status toggle leaves contacts, hierarchy and grants unchanged");
              await page.goto(`${origin}/uzivatele`);
              await page.locator("#users-title").waitFor();
              await page.waitForLoadState("networkidle");
              form = await openAccessUserEditor(page, legacyId);
              assert.equal(await form.getByLabel("Povolené přihlášení", { exact: true }).isChecked(), active, "saved status survives a directory reload");
              assert.equal(await form.getByRole("combobox", { name: "Přímý nadřízený", exact: true }).inputValue(), baseline.managerId);
            }
            uiChecks.push({ role, width, scenario: "Status-only disable and enable preserves legacy hierarchy and grants after reload", status: "passed" });
            form = await openAccessUserEditor(page, "test-report");
          }

          if (width === 375) {
            const baseline = structuredClone(directory.find(item => item.id === "test-report"));
            const rejectedCount = rejectedWrites.length;
            const writeCount = writes.length;
            await form.getByRole("combobox", { name: "Přímý nadřízený", exact: true }).selectOption("legacy-cycle-a");
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("alert").filter({ hasText: "Vazba nadřízených nesmí tvořit kruh." }).waitFor();
            assert.equal(rejectedWrites.length, rejectedCount + 1);
            assert.equal(rejectedWrites.at(-1).managerId, "legacy-cycle-a");
            await form.getByLabel("Jméno", { exact: true }).fill("Kontakt v odmítnutém návrhu");
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("alert").filter({ hasText: "Vazba nadřízených nesmí tvořit kruh." }).waitFor();
            await page.waitForLoadState("networkidle");
            assert.equal(rejectedWrites.length, rejectedCount + 2, "retry still validates the changed manager against the saved baseline, not the failed draft");
            assert.equal(rejectedWrites.at(-1).managerId, "legacy-cycle-a");
            assert.equal(writes.length, writeCount);
            assert.deepEqual(directory.find(item => item.id === "test-report"), baseline);
            await form.getByLabel("Jméno", { exact: true }).fill(baseline.name);
            await form.getByRole("combobox", { name: "Přímý nadřízený", exact: true }).selectOption(baseline.managerId);
            await form.getByRole("button", { name: "Uložit uživatele", exact: true }).click();
            await form.getByRole("status").filter({ hasText: "Změny byly uloženy." }).waitFor();
            assert.equal(Object.hasOwn(writes.at(-1), "managerId"), false);
            uiChecks.push({ role, width, scenario: "Invalid manager shows HTTP 400 validation and remains strict after editing the failed draft", status: "passed" });
          }

          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `Access editor overflow ${width}`);
          await assertUsersPageEndsWithContent(page);
          await assertUsersTableFits(page);
          if (width > 900) await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: path.join(output, `admin-simple-access-${width}.png`), fullPage: true });
          if (width === 375) {
            await form.locator(".access-role-preview").scrollIntoViewIfNeeded();
            await page.screenshot({ path: path.join(output, `admin-simple-access-${width}-permissions.png`) });
          }
          const catalogue = page.locator("[data-access-role-catalog]");
          assert.equal(await catalogue.getByText("Každá role má pevná pravidla.", { exact: false }).isVisible(), true, "role catalogue explanation stays visible");
          assert.equal(await catalogue.locator(".access-role-card:visible").count(), 0, "the long role catalogue starts collapsed");
          await catalogue.locator("summary").click();
          assert.equal(await catalogue.locator(".access-role-card:visible").count(), roles.length);
          assert.equal(await catalogue.getByRole("heading", { name: "Pracovník", exact: true }).isVisible(), true);
          await catalogue.locator("summary").click();
          assert.equal(await catalogue.locator(".access-role-card:visible").count(), 0);
          uiChecks.push({ role, width, scenario: "Access editor layout and expandable role catalogue", status: "passed" });
        }
      }
    }
    if (companyRoles.has(role)) {
      extraCards.set("test-manager-card", { userId: "test-manager", hasLogin: true, isHrOnly: false, role: "management", firstName: role === "admin" ? "Testovací" : "Personální jméno", lastName: "vedoucí", managerId: "" });
      extraCards.set("test-hr-supervisor", { userId: "test-hr-supervisor", hasLogin: false, isHrOnly: true, role: "management", firstName: "Personální", lastName: "karta bez účtu", managerId: "" });
      for (const width of [375, 1440]) {
        extraCards.set("test-hr-only", { userId: "test-hr-only", hasLogin: false, isHrOnly: true, role: "pracovnik", firstName: "Testovací", lastName: "bez účtu", managerId: role === "admin" ? "" : "test-manager", managerName: role === "admin" ? "" : "Testovací vedoucí" });
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${origin}/zamestnanci/test-hr-only`);
        await page.locator("#employee-card-title").waitFor();
        await page.waitForLoadState("networkidle");
        await page.locator(".employee-card-header__actions [data-employee-edit-open]").click();
        let form = page.locator("[data-employee-card-form]");
        assert.equal(await form.locator('[name="department"]').isEnabled(), true, "HR can edit the department of a card without a login");
        assert.equal(await form.locator('[name="position"]').isEnabled(), true, "HR can edit the position of a card without a login");
        assert.equal(await form.locator('[name="role"]').isDisabled(), role !== "admin");
        const manager = form.locator('[name="managerId"]');
        assert.equal(await manager.isDisabled(), role !== "admin");
        assert.equal(await manager.locator('option[value="test-manager"]').count(), 1, "supervisor option uses the login ID even when the card ID differs");
        assert.equal(await manager.locator('option[value="test-manager-card"], option[value="test-hr-supervisor"]').count(), 0, "card IDs and HR-only supervisors are never offered as login managers");
        if (role === "admin") await manager.selectOption("test-manager");
        assert.equal(await manager.inputValue(), "test-manager");
        const department = `Personální oddělení ${width}`;
        const position = `Pracovní zařazení ${width}`;
        await form.locator('[name="department"]').fill(department);
        await form.locator('[name="position"]').fill(position);
        const before = employeeWrites.length;
        await form.getByRole("button", { name: "Uložit zaměstnance", exact: true }).click();
        await page.getByText("Karta zaměstnance byla uložena.", { exact: true }).waitFor();
        assert.equal(employeeWrites.length, before + 1);
        assert.equal(employeeWrites.at(-1).id, "test-hr-only");
        assert.equal(employeeWrites.at(-1).payload.managerId, "test-manager");
        assert.equal(Object.hasOwn(employeeWrites.at(-1).payload, "managerName"), false, "the form sends the supervisor identity; the API resolves the canonical name");
        assert.equal(extraCards.get("test-hr-only").managerName, "Testovací vedoucí", "the saved name comes from the login directory, not the differently named HR card");
        assert.equal(employeeWrites.at(-1).payload.department, department);
        assert.equal(employeeWrites.at(-1).payload.position, position);
        await page.reload();
        await page.locator("#employee-card-title").waitFor();
        await page.waitForLoadState("networkidle");
        await page.locator(".employee-card-header__actions [data-employee-edit-open]").click();
        form = page.locator("[data-employee-card-form]");
        assert.equal(await form.locator('[name="department"]').inputValue(), department);
        assert.equal(await form.locator('[name="position"]').inputValue(), position);
        assert.equal(await form.locator('[name="managerId"]').inputValue(), "test-manager");
        await page.locator(".employee-editor__header [data-employee-edit-close]").click();
        await selectEmployeeTab(page, "work");
        assert.equal(await page.locator(".employee-detail-readonly-grid > div")
          .filter({ has: page.getByText("Nadřízený", { exact: true }) }).locator("dd").innerText(), "Testovací vedoucí", "the canonical supervisor name survives API readback and is shown after reload");
        uiChecks.push({ role, width, scenario: "HR-only department and position save/readback; supervisor selection uses linked login ID and excludes HR-only cards", status: "passed" });
      }
      extraCards.clear();
    }
    if (["kancelar", "management", "pracovnik", "readonly"].includes(role)) {
      actorOverrides = { deniedModules: ["dashboard"] };
      const requestStart = apiRequests.length;
      await page.goto(`${origin}/dashboard`);
      await page.locator("#module-title").filter({ hasText: "Nemáte oprávnění" }).waitFor();
      assert.equal(await page.locator("#home-title").count(), 0);
      assert.equal(apiRequests.slice(requestStart).some(url => /\/api\/vehicles|\/api\/vehicle-tracking/.test(url)), false);
    }
    assert.deepEqual(errors, [], `${role} page errors`);
    await context.close();
  }
  await writeFile(path.join(output, "browser-results.json"), JSON.stringify(results, null, 2));
  await writeFile(path.join(output, "browser-ui-checks.json"), JSON.stringify(uiChecks, null, 2));
  console.log(`Passed ${results.length} role/viewport combinations and negative checks: HP, direct routes, own/team data, private tabs, Admin-only edits, medical read-only, legacy URLs, mobile overflow.`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
