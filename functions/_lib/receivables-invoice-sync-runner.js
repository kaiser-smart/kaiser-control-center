import { getModuleDatabase, getArchiveDatabase } from "./databases.js";
import { getReceivablesFinanceReferences } from "./receivables-finance-references.js";
import { RECEIVABLES_LEDGER_FINANCE_REVISION } from "./receivables-ledger-sync.js";
const DB_BINDING = "DB_ARCHIVE / DB_AUDIT";
const DATABASE_NAME = "smart-odpady";
const MODULE_KEY = "receivables";
const RUNNER_NAME = "receivables-vistos-invoice-sync";
const RULE_ID = "receivables-vistos-invoice-sync";
const TIME_ZONE = "Europe/Prague";
const SLOT_MS = 15 * 60 * 1000;
const DAILY_HOURS = new Set([6, 10, 14, 18]);

function clean(value) {
  return String(value ?? "").trim();
}

function nullable(value) {
  return clean(value) || null;
}

function randomId(prefix) {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${suffix}`;
}

function database(env) {
  const db = getModuleDatabase(env, { moduleName: "receivables-invoice-sync-runner", allowedDomains: ["archive","audit"], defaultDomain: "archive", required: false });
  if (!db) throw new Error(`Cloudflare D1 binding ${DB_BINDING} není dostupný pro Pohledávky runner.`);
  return db;
}

function bulkWritesBlocked(env) {
  // Legacy-wide stop remains for other modules. The invoice-only opt-in uses its own live archive capacity check.
  return clean(env?.D1_CAPACITY_BLOCK_BULK_WRITES).toLowerCase() === "true"
    && clean(env?.RECEIVABLES_INVOICE_SYNC_ENABLED).toLowerCase() !== "true";
}

function appBaseUrl(env) {
  return clean(env?.APP_BASE_URL || "https://smart-odpady.ai").replace(/\/+$/, "");
}

function slotIso(now) {
  return new Date(Math.floor(now.getTime() / SLOT_MS) * SLOT_MS).toISOString();
}

function localTimeParts(now) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(now);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

export function scheduledReceivablesAction(now) {
  const parts = localTimeParts(now);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  if (minute === 30 && DAILY_HOURS.has(hour)) return "incremental";
  return "";
}

export function mostRecentReceivablesSourceSlot(now) {
  // Prague's daily slots are outside the DST transition hour. Search UTC instants,
  // rather than assuming the current UTC offset also applied on the preceding day.
  let candidate = new Date(now);
  candidate.setUTCMinutes(30, 0, 0);
  if (candidate > now) candidate = new Date(candidate.getTime() - 3_600_000);
  for (let hours = 0; hours < 36; hours += 1) {
    if (scheduledReceivablesAction(candidate)) return candidate.toISOString();
    candidate = new Date(candidate.getTime() - 3_600_000);
  }
  return null;
}

async function pendingAction(db, env, now) {
  const full = await db.prepare(`SELECT id, status, row_count, parser_summary_json FROM receivable_import_batches
    WHERE source = 'vistos' AND import_kind = 'vistos_invoice_snapshot'
    ORDER BY created_at DESC LIMIT 1`).first();
  if (!full) return { action: "full" };
  if (["snapshot_capped", "snapshot_running", "snapshot_loading"].includes(full.status)) return { action: "continue_full" };
  let summary = {};
  try { summary = JSON.parse(full.parser_summary_json || "{}"); } catch {}
  if (summary.reconciliationApplying === true) return { action: "", waitingReason: "reconciliation_applying" };
  const delta = await db.prepare(`SELECT status FROM receivable_import_batches
    WHERE source = 'vistos' AND import_kind = 'vistos_invoice_incremental'
      AND status IN ('incremental_loading', 'incremental_running', 'incremental_applying')
    ORDER BY created_at DESC LIMIT 1`).first();
  if (delta) return { action: "continue_incremental" };
  if (full.status !== "snapshot") return { action: "", waitingReason: "source_snapshot_not_complete" };
  const planned = mostRecentReceivablesSourceSlot(now);
  if (!summary.syncedThrough || !Number.isFinite(Date.parse(summary.syncedThrough))
      || Date.parse(summary.syncedThrough) < Date.parse(planned)) return { action: "incremental" };
  const references = await getReceivablesFinanceReferences(env);
  const dictionaries = { ...(summary.financialDictionaries || {}), ...references.dictionaries };
  const published = summary.ledgerPublication || {};
  const current = summary.mappingRevision && published.mappingRevision === summary.mappingRevision
    && published.syncedThrough === summary.syncedThrough
    && published.financeRevision === RECEIVABLES_LEDGER_FINANCE_REVISION
    && (published.referencesRevision || null) === (references.revision || null)
    && Number(published.totalRows) === Number(full.row_count)
    && (published.dictionaryRevision || null) === (dictionaries.currency?.revision || null)
    && (published.statusDictionaryRevision || null) === (dictionaries.status?.revision || null)
    && ["published", "published_with_review"].includes(published.status);
  return { action: current ? "" : "publish" };
}

function isUniqueDedupeError(error) {
  const message = clean(error?.message);
  return message.includes("UNIQUE constraint failed") || message.includes("idx_module_automation_runs_dedupe");
}

async function insertRuns(db, run) {
  await db.batch([
    db.prepare(`
      INSERT INTO module_automation_runner_runs (
        id, module_key, runner_name, started_at, scheduled_at, triggered_by, status,
        rules_total, message, d1_binding, database_name, cron, time_zone, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', 1, ?, ?, ?, ?, ?, ?)
    `).bind(
      run.runnerRunId, MODULE_KEY, RUNNER_NAME, run.startedAt, run.scheduledAt,
      run.triggeredBy, run.message, DB_BINDING, DATABASE_NAME, run.cron, TIME_ZONE, run.startedAt
    ),
    db.prepare(`
      INSERT INTO module_automation_runs (
        id, rule_id, module_key, started_at, status, message, triggered_by, dedupe_key
      ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)
    `).bind(
      run.automationRunId, RULE_ID, MODULE_KEY, run.startedAt, run.message, run.triggeredBy, run.dedupeKey
    )
  ]);
}

async function finishRuns(db, run, result) {
  await db.batch([
    db.prepare(`
      UPDATE module_automation_runs
      SET finished_at = ?, status = ?, message = ?, error_code = ?
      WHERE id = ?
    `).bind(result.finishedAt, result.status, result.message, nullable(result.errorCode), run.automationRunId),
    db.prepare(`
      UPDATE module_automation_runner_runs
      SET finished_at = ?, status = ?, dry_run_count = ?, skipped_count = ?, failed_count = ?,
          message = ?, error_code = ?
      WHERE id = ?
    `).bind(
      result.finishedAt, result.status, result.status === "dry_run" ? 1 : 0,
      result.status === "skipped" ? 1 : 0, result.status === "error" ? 1 : 0,
      result.message, nullable(result.errorCode), run.runnerRunId
    )
  ]);
}

async function callPages(env, action, scheduledAt) {
  const token = clean(env?.RECEIVABLES_RUNNER_TOKEN);
  if (!token) {
    return { ok: false, code: "receivables_runner_token_missing", message: "Runner nemá nastavený RECEIVABLES_RUNNER_TOKEN." };
  }
  const response = await fetch(`${appBaseUrl(env)}/api/receivables/vistos/invoice-sync-internal`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action, scheduledAt, runner: RUNNER_NAME })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    return {
      ok: false,
      code: payload.code || "receivables_pages_sync_failed",
      message: payload.error || "Interní Pages synchronizace Pohledávek selhala."
    };
  }
  return { ok: true, payload };
}

// Keep each Pages invocation bounded to its existing 20 x 50 row ceiling.
// Only the dedicated quarter-hour worker can continue a publication; never
// repeat a Vistos import or replay an uncertain commit in the same slot.
const MAX_PUBLICATION_CALLS = 5;
const CONTINUE_BEFORE_MS = 100_000;

async function callScheduledPages(env, action, scheduledAt, triggeredBy) {
  const started = Date.now();
  let reply = await callPages(env, action, scheduledAt);
  if (action !== "publish" || triggeredBy !== "invoice-cloudflare-cron") return reply;
  let previous = null;
  let wrote = false;
  for (let calls = 1; ; calls++) {
    if (!reply.ok) return { ...reply, writesLedger: wrote };
    const payload = reply.payload;
    const result = payload.result;
    const p = payload.ledgerPublication;
    const committed = payload.writesLedger === true && result?.writesLedger === true;
    wrote ||= payload.writesLedger === true || result?.writesLedger === true;
    const progressing = committed && payload.action === "publish" && payload.apiStatus === "ready"
      && result.persisted === true && result.done === false && result.overloadRecoveries === 0
      && result.recoveredPages === 0 && result.pages > 0 && result.pages === result.attempts
      && p?.status === "publishing" && p.resumeRequired === true && p.publishing === true
      && !p.lastError && !p.waitingReason && p.currentSourceVersion
      && Number.isSafeInteger(p.processedRows) && Number.isSafeInteger(p.totalRows)
      && p.processedRows > 0 && p.processedRows < p.totalRows
      && (!previous || (previous.currentSourceVersion === p.currentSourceVersion
        && previous.totalRows === p.totalRows && p.processedRows > previous.processedRows));
    if (!progressing || calls >= MAX_PUBLICATION_CALLS || Date.now() - started >= CONTINUE_BEFORE_MS) {
      return { ...reply, payload: { ...payload, writesLedger: wrote } };
    }
    previous = p;
    reply = await callPages(env, "publish", scheduledAt);
  }
}

export async function runReceivablesInvoiceSyncAutomation(env, options = {}) {
  const now = new Date(Number(options.scheduledTime || Date.now()));
  if (bulkWritesBlocked(env)) {
    return {
      mode: "staging-only",
      status: "blocked",
      moduleKey: MODULE_KEY,
      action: "",
      message: "Vistos invoice snapshot je dočasně zablokovaný kapacitní pojistkou D1.",
      capacityGuard: true
    };
  }
  const db = database(env);
  const archive = getArchiveDatabase(env);
  const sizeProbe = await archive.prepare("SELECT 1 AS capacity_probe").all();
  const bytes = Number(sizeProbe?.meta?.size_after || 0);
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes >= 8_500_000_000) {
    return { mode: "staging-only", status: "blocked", moduleKey: MODULE_KEY, action: "",
      capacityGuard: true, message: "Import faktur čeká na ověření volné kapacity archivu." };
  }
  const pending = await pendingAction(db, env, now);
  if (pending.waitingReason) return { mode: "mirror-sync", status: "waiting", moduleKey: MODULE_KEY,
    action: "", waitingReason: pending.waitingReason, writesLedger: false };
  let action = pending.action;
  if (!action && options.ensureInitialSync === true) {
    const previousSuccess = await db.prepare(`SELECT id FROM module_automation_runner_runs
      WHERE runner_name = ? AND triggered_by = ? AND status = 'dry_run'
      LIMIT 1`).bind(RUNNER_NAME, clean(options.triggeredBy) || "cloudflare-cron").first();
    // Activating the dedicated runner must catch up an existing snapshot immediately.
    // Failed calls do not satisfy this condition; an unfinished batch is resumed above.
    if (!previousSuccess) action = "incremental";
  }
  if (!action) {
    return { mode: "staging-only", status: "not_scheduled", moduleKey: MODULE_KEY, action: "" };
  }

  const startedAt = new Date().toISOString();
  const localParts = localTimeParts(now);
  const scheduledKey = [localParts.year, localParts.month, localParts.day, localParts.hour, localParts.minute].join("");
  const actionKey = action === "full" || action === "incremental" ? scheduledKey : slotIso(now);
  const run = {
    runnerRunId: randomId("module-automation-runner-run"),
    automationRunId: randomId("module-automation-run"),
    startedAt,
    scheduledAt: now.toISOString(),
    triggeredBy: clean(options.triggeredBy) || "cloudflare-cron",
    cron: clean(options.cron) || "*/15 * * * *",
    dedupeKey: [RUNNER_NAME, action, actionKey].join(":"),
    message: `Načítání a publikace faktur Vistos: ${action}. Ratingy, ISIR a komunikace jsou vypnuté.`
  };

  try {
    await insertRuns(db, run);
  } catch (error) {
    if (!isUniqueDedupeError(error)) throw error;
    return {
      mode: "staging-only",
      status: "skipped",
      moduleKey: MODULE_KEY,
      action,
      dedupeKey: run.dedupeKey,
      message: "Běh tohoto patnáctiminutového slotu už existuje."
    };
  }

  try {
    const pages = await callScheduledPages(env, action, now.toISOString(), options.triggeredBy);
    const finishedAt = new Date().toISOString();
    if (!pages.ok) {
      await finishRuns(db, run, {
        finishedAt,
        status: "error",
        message: pages.message,
        errorCode: pages.code
      });
      return {
        mode: "staging-only", status: "error", moduleKey: MODULE_KEY, action,
        runnerRunId: run.runnerRunId, message: pages.message, errorCode: pages.code, writesLedger: pages.writesLedger === true
      };
    }

    const result = pages.payload.result || {};
    const summary = result.summary || result.snapshot?.summary || {};
    const batch = result.batch || result.snapshot?.batch || {};
    const complete = ["snapshot", "incremental"].includes(batch.status) && !result.syncBusy;
    const publication = pages.payload.ledgerPublication || result.ledgerPublication || result.publication;
    const message = publication
      ? `Publikace faktur ${publication.status}: ${publication.processedRows}/${publication.totalRows}, ke kontrole ${publication.reviewCount}.`
      : `Vistos faktury ${complete ? "synchronizovány" : "rozpracovány"}: ${action}, batch ${batch.id || "-"}, řádků ${summary.loadedRows ?? batch.rowCount ?? 0}/${summary.totalRows ?? batch.rowCount ?? 0}.`;
    await finishRuns(db, run, { finishedAt, status: "dry_run", message, errorCode: "" });
    return {
      mode: "mirror-sync",
      status: "dry_run",
      moduleKey: MODULE_KEY,
      action,
      runnerRunId: run.runnerRunId,
      batchId: batch.id || "",
      rowCount: summary.loadedRows ?? batch.rowCount ?? 0,
      totalRows: summary.totalRows ?? batch.rowCount ?? 0,
      message,
      writesLedger: pages.payload.writesLedger === true || result.writesLedger === true,
      ledgerPublication: publication || null,
      calculatesRealRating: false,
      sendsCustomerCommunication: false,
      startsAutomation: false,
      importsKbPayments: false
    };
  } catch (error) {
    const finishedAt = new Date().toISOString();
    const message = "Načítání nebo publikace faktur selhaly; další běh naváže na uložený postup.";
    await finishRuns(db, run, { finishedAt, status: "error", message, errorCode: "receivables_invoice_sync_failed" });
    throw error;
  }
}
