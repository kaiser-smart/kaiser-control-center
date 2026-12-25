import { getModuleDatabase } from "./databases.js";
const DB_BINDING = "DB_AUDIT / DB_CORE";
import { listDataBoxMessages } from "./data-box-store.js";
import { archiveDataBoxMessage, prepareDataBoxAction } from "./data-box-actions-store.js";
import { listModuleRules, normalizeModuleRuleModuleKey } from "./module-rules-store.js";

// Pravidla Datových schránek jsou autorizována pod kanonickým modulem.
// "data-box" je jen historický interní prefix pro idempotency klíče.
const MODULE_KEY = "data-box-plus";
const RUNNER_NAME = "data-box-cloud-runner";
const DEFAULT_CRON = "*/30 * * * *";
const DEFAULT_TIME_ZONE = "Europe/Prague";

function cleanString(value) {
  return String(value ?? "").trim();
}

function nullableString(value) {
  const cleaned = cleanString(value);
  return cleaned || null;
}

function randomId(prefix) {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${suffix}`;
}

function database(env) {
  const db = getModuleDatabase(env, { moduleName: "data-box-automation-runner", allowedDomains: ["audit","core"], defaultDomain: "audit", required: false });
  if (!db) {
    throw new Error(`Cloudflare D1 binding ${DB_BINDING} není dostupný pro DS runner.`);
  }
  return db;
}

function parseJson(value, fallback = {}) {
  if (typeof value === "object" && value !== null) return value;
  try {
    return JSON.parse(value || "");
  } catch {
    return fallback;
  }
}

function searchText(parts) {
  return parts
    .filter(Boolean)
    .join(" ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function containsAny(haystack, needles = []) {
  const normalized = searchText([haystack]);
  const values = Array.isArray(needles) ? needles : [needles];
  const active = values.map((item) => searchText([item])).filter(Boolean);
  return !active.length || active.some((needle) => normalized.includes(needle));
}

export function dataBoxAutomationReceivedMessage(message = {}) {
  return cleanString(message.direction || "received").toLowerCase() !== "sent";
}

export function messageMatchesRule(message, rule) {
  if (!dataBoxAutomationReceivedMessage(message)) return false;
  const conditions = parseJson(rule.conditions, {});
  const sender = searchText([message.senderName, message.senderBoxId]);
  const text = searchText([
    message.subject,
    message.senderName,
    message.senderBoxId,
    message.recipientName,
    message.recipientBoxId,
    message.isdsMessageId,
    message.id
  ]);
  const mailboxCondition = conditions.mailboxId || conditions.dataBoxId || conditions.mailboxIds || conditions.dataBoxIds || "";
  const mailboxIds = Array.isArray(mailboxCondition)
    ? mailboxCondition.map(cleanString).filter(Boolean)
    : cleanString(mailboxCondition)
      ? [cleanString(mailboxCondition)]
      : [];

  return (!mailboxIds.length || mailboxIds.includes(cleanString(message.dataBoxId)))
    && containsAny(sender, conditions.anySender || conditions.senderContains)
    && containsAny(text, conditions.anyText || conditions.textContains || conditions.subjectContains);
}

export function normalizeAction(rule) {
  const actions = parseJson(rule.actions, {});
  const type = cleanString(actions.type || actions.action || "ARCHIVE").toUpperCase();
  const recipients = Array.isArray(actions.recipients)
    ? actions.recipients.map(cleanString).filter(Boolean)
    : cleanString(actions.recipient)
      ? [cleanString(actions.recipient)]
      : [];

  return {
    type,
    recipients,
    allowAutomaticArchive: actions.allowAutomaticArchive === true
      && cleanString(actions.safetyClassification).toLowerCase() === "informational"
  };
}

export function dataBoxAutomationDedupeKey(actionType, messageId, recipient = "") {
  const type = cleanString(actionType).toLowerCase();
  const id = cleanString(messageId);
  if (type === "email") {
    return `data-box:email:${id}:${cleanString(recipient).toLowerCase()}`;
  }
  if (type === "archive") {
    return `data-box:archive:${id}`;
  }
  return `data-box:${type || "action"}:${id}:${cleanString(recipient).toLowerCase()}`;
}

async function insertAutomationRun(db, run) {
  await db
    .prepare(`
      INSERT INTO module_automation_runs (
        id,
        rule_id,
        module_key,
        started_at,
        finished_at,
        status,
        message,
        error_code,
        triggered_by,
        dedupe_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(
      run.id,
      run.ruleId,
      MODULE_KEY,
      run.startedAt,
      run.finishedAt,
      run.status,
      nullableString(run.message),
      nullableString(run.errorCode),
      nullableString(run.triggeredBy),
      nullableString(run.dedupeKey)
    )
    .run();
}

async function insertRunnerRun(db, run) {
  await db
    .prepare(`
      INSERT INTO module_automation_runner_runs (
        id,
        module_key,
        runner_name,
        started_at,
        scheduled_at,
        finished_at,
        triggered_by,
        status,
        rules_total,
        dry_run_count,
        skipped_count,
        failed_count,
        message,
        error_code,
        d1_binding,
        database_name,
        cron,
        time_zone,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(
      run.id,
      MODULE_KEY,
      RUNNER_NAME,
      run.startedAt,
      nullableString(run.scheduledAt),
      nullableString(run.finishedAt),
      nullableString(run.triggeredBy),
      run.status,
      Number(run.rulesTotal || 0),
      Number(run.dryRunCount || 0),
      Number(run.skippedCount || 0),
      Number(run.failedCount || 0),
      nullableString(run.message),
      nullableString(run.errorCode),
      DB_BINDING,
      cleanString(run.databaseName || "smart-odpady"),
      cleanString(run.cron || DEFAULT_CRON),
      cleanString(run.timeZone || DEFAULT_TIME_ZONE),
      run.createdAt
    )
    .run();
}

async function updateRunnerRun(db, id, patch) {
  await db
    .prepare(`
      UPDATE module_automation_runner_runs
      SET
        finished_at = ?,
        status = ?,
        rules_total = ?,
        dry_run_count = ?,
        skipped_count = ?,
        failed_count = ?,
        message = ?,
        error_code = ?
      WHERE id = ?
    `)
    .bind(
      patch.finishedAt,
      patch.status,
      Number(patch.rulesTotal || 0),
      Number(patch.dryRunCount || 0),
      Number(patch.skippedCount || 0),
      Number(patch.failedCount || 0),
      nullableString(patch.message),
      nullableString(patch.errorCode),
      id
    )
    .run();
}

async function updateRuleRunState(db, rule, state) {
  await db
    .prepare(`
      UPDATE module_rules
      SET
        last_run_at = ?,
        last_run_status = ?,
        last_run_message = ?,
        updated_at = ?
      WHERE module_key = ? AND id = ?
    `)
    .bind(state.finishedAt, state.status, state.message, state.finishedAt, MODULE_KEY, rule.id)
    .run();
}

async function runMatchedAction(env, rule, action, message, options) {
  if (!dataBoxAutomationReceivedMessage(message)) {
    return { status: "skipped", message: "Odeslaná datová zpráva je pouze historie. Automatizace ji nezpracovala." };
  }

  if (action.type === "ARCHIVE") {
    if (cleanString(message.status).toLowerCase() === "archived") {
      return { status: "skipped", message: "Zpráva už je archivovaná." };
    }
    if (options.mode === "live" && options.confirmed === true && action.allowAutomaticArchive) {
      await archiveDataBoxMessage(env, message.id, { confirmed: true }, options.currentUser);
      return { status: "archived", message: "Archivováno." };
    }
    if (options.mode === "live" && options.confirmed === true) {
      const prepared = await prepareDataBoxAction(env, message, "archive", {
        recipient: "",
        subject: message.subject,
        bodyPreview: `Pravidlo ${rule.title}: archivace čeká na ruční potvrzení.`,
        dedupeKey: dataBoxAutomationDedupeKey("archive", message.id),
        result: {
          ruleId: rule.id,
          requiresConfirmation: true,
          safetyReason: "Automatická archivace není pro pravidlo výslovně povolená jako čistě informační."
        }
      }, options.currentUser);
      return {
        status: "requires_confirmation",
        message: prepared.wasCreated
          ? "Archivace byla připravena k ručnímu potvrzení."
          : "Archivace už čeká na ruční potvrzení nebo byla dříve zpracovaná."
      };
    }
    return {
      status: "dry_run",
      message: action.allowAutomaticArchive
        ? "Shoda pro bezpečnou informační archivaci. Dry-run nic nezměnil."
        : "Shoda pro archivaci. Archivace vyžaduje ruční potvrzení."
    };
  }

  if (action.type === "SEND_EMAIL") {
    const recipients = action.recipients.length ? action.recipients : [""];
    let preparedCount = 0;
    let pendingCount = 0;
    let completedCount = 0;
    for (const recipient of recipients) {
      const dedupeKey = dataBoxAutomationDedupeKey("email", message.id, recipient);
      if (options.mode === "live" && options.confirmed === true && recipient) {
        const prepared = await prepareDataBoxAction(env, message, "email", {
          recipient,
          subject: message.subject,
          bodyPreview: `Pravidlo ${rule.title}: připraveno k ručnímu potvrzení e-mailu.`,
          dedupeKey,
          result: { ruleId: rule.id, requiresConfirmation: true }
        }, options.currentUser);
        if (prepared.wasCreated) {
          preparedCount += 1;
        } else if (["sent", "archived"].includes(cleanString(prepared.status).toLowerCase())) {
          completedCount += 1;
        } else {
          pendingCount += 1;
        }
      }
    }
    if (options.mode !== "live" || options.confirmed !== true) {
      return { status: "dry_run", message: "Shoda pro e-mail. E-mail nebyl odeslán ani připraven." };
    }
    if (preparedCount || pendingCount) {
      return {
        status: "requires_confirmation",
        message: `Nově připraveno ${preparedCount}, už čeká ${pendingCount}, dříve dokončeno ${completedCount}. Žádný e-mail nebyl automaticky odeslán.`
      };
    }
    return {
      status: "skipped",
      message: `Nově připraveno 0, dříve dokončeno ${completedCount}. Žádný e-mail nebyl automaticky odeslán.`
    };
  }

  return { status: "skipped", message: `Nepodporovaný typ akce ${action.type}.` };
}

async function runSingleRule(env, db, rule, messages, options) {
  const startedAt = new Date().toISOString();
  const action = normalizeAction(rule);
  const matches = messages.filter((message) => messageMatchesRule(message, rule));
  const results = [];

  for (const message of matches) {
    results.push(await runMatchedAction(env, rule, action, message, options));
  }

  const finishedAt = new Date().toISOString();
  const failedCount = results.filter((item) => item.status === "failed").length;
  const confirmationCount = results.filter((item) => item.status === "requires_confirmation").length;
  const processedCount = results.filter((item) => ["archived", "processed"].includes(item.status)).length;
  const status = failedCount
    ? "partial_error"
    : confirmationCount
      ? "requires_confirmation"
      : options.mode === "live" && options.confirmed === true && processedCount
        ? "processed"
        : options.mode === "live" && options.confirmed === true
          ? "skipped"
          : "dry_run";
  const message = matches.length
    ? `${matches.length} shod. ${results.map((item) => item.message).filter(Boolean).join(" ")}`
    : "Bez shod.";
  const run = {
    id: randomId("data-box-rule-run"),
    ruleId: rule.id,
    startedAt,
    finishedAt,
    status,
    message,
    errorCode: failedCount ? "data_box_rule_partial_error" : "",
    triggeredBy: options.triggeredBy,
    dedupeKey: `data-box:${options.mode}:${rule.id}:${startedAt}`
  };

  await insertAutomationRun(db, run);
  await updateRuleRunState(db, rule, { finishedAt, status, message });
  return {
    ruleId: rule.id,
    title: rule.title,
    status,
    matches: matches.length,
    message
  };
}

// Scheduler-only preview. Never pass DS+ record IDs into the legacy action store.
function previewError(code, message) {
  return Object.assign(new Error(message), { code });
}

function previewRule(row) {
  const conditions = parseJson(row.conditions_json, null);
  const actions = parseJson(row.actions_json, null);
  const strings = (list) => Array.isArray(list)
    && list.every((item) => typeof item === "string" && item.trim());
  // An unknown predicate must not silently become a match-all.
  const allowed = ["anySender", "anyText", "mailboxIds", "dataBoxIds"];
  if (!conditions || !Object.keys(conditions).length
    || !Object.entries(conditions).every(([key, value]) => allowed.includes(key) && strings(value))
    || !(conditions.anySender?.length || conditions.anyText?.length)
    || (conditions.mailboxIds && conditions.dataBoxIds)
    || conditions.mailboxIds?.length === 0 || conditions.dataBoxIds?.length === 0
    || !["ARCHIVE", "SEND_EMAIL"].includes(actions?.type)
    || Object.keys(actions).some((key) => !["type", "recipients"].includes(key))
    || (actions.type === "SEND_EMAIL" && (!strings(actions.recipients) || !actions.recipients.length))) {
    throw previewError("data_box_rule_unsupported", "Pravidlo nelze jednoznačně vyhodnotit. Zkontrolujte podmínky a akce.");
  }
  return { conditions, actions };
}

async function previewScheduledRules(env, db) {
  const canonical = normalizeModuleRuleModuleKey(MODULE_KEY);
  // One snapshot. The legacy alias is a read filter, never a permission module.
  const { results: rows } = await db.prepare(`
    SELECT module_key, conditions_json, actions_json, trigger_type, cloud_runner, schedule_cron
    FROM module_rules
    WHERE module_key IN (?, ?) AND status = 'active' AND is_automation = 1
    LIMIT 101
  `).bind(canonical, "data-box").all();
  if (rows.length > 100) {
    throw previewError("data_box_rule_overflow", "Přes 100 pravidel. Částečný náhled byl zastaven.");
  }
  if (new Set(rows.map((row) => row.module_key)).size > 1) {
    throw previewError("data_box_rules_overlap", "Aktivní pravidla jsou pod oběma klíči. Před vyhodnocením je nutná kontrola překryvu.");
  }
  if (rows.some((row) => row.trigger_type !== "time"
    || row.cloud_runner !== RUNNER_NAME || row.schedule_cron !== DEFAULT_CRON)) {
    throw previewError("data_box_schedule_unsupported", "Ověřte plán a cílový program u aktivních pravidel.");
  }
  const rules = rows.map(previewRule);
  const messages = getModuleDatabase(env, {
    moduleName: "data-box-automation-runner", allowedDomains: ["messages"]
  });
  const { results: inbox } = await messages.prepare(`
    SELECT id, direction, mailbox_id AS dataBoxId, isds_message_id AS isdsMessageId,
      sender_name AS senderName, sender_box_id AS senderBoxId,
      recipient_name AS recipientName, recipient_box_id AS recipientBoxId, subject
    FROM data_box_plus_messages
    WHERE direction = 'received'
    ORDER BY COALESCE(delivered_at, received_at, stored_at) DESC, stored_at DESC, id DESC
    LIMIT 100
  `).all();

  const proposed = new Set();
  let matches = 0;
  for (const rule of rules) {
    const action = normalizeAction(rule);
    for (const item of inbox) {
      if (!messageMatchesRule(item, rule)) continue;
      matches++;
      if (action.type === "ARCHIVE") {
        proposed.add(dataBoxAutomationDedupeKey("archive", item.id));
      } else {
        for (const recipient of action.recipients) {
          proposed.add(dataBoxAutomationDedupeKey("email", item.id, recipient));
        }
      }
    }
  }
  const source = rows[0]?.module_key;
  const message = source
    ? `DS+ náhled (${source}): pravidla ${rules.length}, přijaté zprávy ${inbox.length}, shody ${matches}, unikátní akce ${proposed.size}. Žádné akce neprovedeny.`
    : "Žádné aktivní pravidlo pro tento půlhodinový plán.";
  return { count: rules.length, message };
}

export async function runDataBoxAutomation(env, options = {}) {
  const db = database(env);
  const mode = cleanString(options.mode || "dry-run") === "live" ? "live" : "dry-run";
  const confirmed = options.confirmed === true;
  const startedAt = new Date().toISOString();
  const runnerRunId = randomId("data-box-runner-run");
  const triggeredBy = cleanString(options.triggeredBy || (mode === "live" ? "manual-confirmed" : "manual-dry-run"));

  await insertRunnerRun(db, {
    id: runnerRunId,
    startedAt,
    scheduledAt: cleanString(options.scheduledAt || startedAt),
    finishedAt: "",
    triggeredBy,
    status: "running",
    rulesTotal: 0,
    dryRunCount: 0,
    skippedCount: 0,
    failedCount: 0,
    message: mode === "live"
      ? "DS runner ověřuje podmínky ostrého režimu."
      : "DS runner spuštěn v dry-run režimu. E-maily ani DS zprávy se neodesílají.",
    createdAt: startedAt
  });

  let previewCount = 0;
  let rules = [];
  let results = [];
  let status = "dry_run";
  let message = "";
  let errorCode = "";

  try {
    if (triggeredBy === "cloudflare-cron") {
      if (mode !== "dry-run" || confirmed) {
        throw previewError("data_box_live_not_enabled", "DS+ plán podporuje pouze náhled. Ostré akce nejsou povoleny.");
      }
      const preview = await previewScheduledRules(env, db);
      previewCount = preview.count;
      message = preview.message;
      status = previewCount ? "dry_run" : "skipped";
    } else {
      rules = (await listModuleRules(env, MODULE_KEY))
        .filter((rule) => rule.status === "active" && rule.isAutomation);
      const messages = await listDataBoxMessages(env, { limit: 100, direction: "received" });
      results = [];

      for (const rule of rules) {
        results.push(await runSingleRule(env, db, rule, messages, {
          mode,
          confirmed,
          triggeredBy,
          currentUser: options.currentUser || {}
        }));
      }

      const matches = results.reduce((sum, item) => sum + Number(item.matches || 0), 0);
      const waitingConfirmations = results.filter((item) => item.status === "requires_confirmation").length;
      if (!rules.length) {
        status = "skipped";
        message = "V cloud DB nejsou aktivní DS automatizace.";
      } else if (mode === "live" && confirmed) {
        status = waitingConfirmations ? "requires_confirmation" : "processed";
        message = `DS runner zpracoval ${rules.length} pravidel, ${matches} shod. ${waitingConfirmations} pravidel má akce čekající na ruční potvrzení. Automatické odesílání e-mailů a DS odpovědí je vypnuté.`;
      } else {
        status = "dry_run";
        message = `DS runner ověřil ${rules.length} pravidel, ${matches} shod. Ostré akce neprovedeny.`;
      }
    }
  } catch (error) {
    status = "error";
    if (triggeredBy === "cloudflare-cron" && !String(error?.code || "").startsWith("data_box_")) {
      message = "Nepodařilo se ověřit vstupy náhledu DS+.";
      errorCode = error?.code === "database_binding_missing" ? "database_binding_missing" : "data_box_preview_failed";
    } else {
      message = cleanString(error?.message || "DS runner selhal.");
      errorCode = cleanString(error?.code || "data_box_runner_failed");
    }
  }

  const finishedAt = new Date().toISOString();
  const failedCount = status === "error" ? 1 : results.filter((item) => item.status === "partial_error" || item.status === "error").length;
  const dryRunCount = previewCount || results.filter((item) => item.status === "dry_run").length;
  const skippedCount = results.filter((item) => item.status === "skipped").length;

  await updateRunnerRun(db, runnerRunId, {
    finishedAt,
    status,
    rulesTotal: previewCount || rules.length,
    dryRunCount,
    skippedCount,
    failedCount,
    message,
    errorCode
  });

  return {
    apiStatus: "ready",
    mode,
    confirmed,
    runner: RUNNER_NAME,
    runnerRunId,
    status,
    message,
    startedAt,
    finishedAt,
    rulesTotal: previewCount || rules.length,
    dryRunCount,
    skippedCount,
    failedCount,
    results
  };
}
