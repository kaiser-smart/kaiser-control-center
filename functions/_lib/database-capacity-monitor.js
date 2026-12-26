import { CAPACITY_THRESHOLDS, capacityState, estimateDaysToFull } from "./database-capacity.js";
import {
  COLLECTION_ARCHIVE_REFRESH_CEILING, COLLECTION_ROUTES_REFRESH_MAX_BYTES
} from "./collection-routes-refresh-capacity.js";
import {
  getArchiveDatabase,
  getAuditDatabase,
  getCoreDatabase,
  getLegacyDatabase,
  getMessagesDatabase
} from "./databases.js";

const DATABASES = Object.freeze([
  {
    domain: "legacy",
    name: "SMART_ODPADY_DB",
    id: "6d9ab099-fa10-4245-b06b-e146b63450a9",
    get: (env) => getLegacyDatabase(env, {
      moduleName: "database-capacity-monitor",
      purpose: "capacity and object inventory read"
    })
  },
  { domain: "core", name: "SMART_ODPADY_CORE", id: "7babb37a-dc19-4bbc-b4f8-3346f4e1aa23", get: getCoreDatabase },
  { domain: "messages", name: "SMART_ODPADY_MESSAGES", id: "8aeb65e8-9f53-4c93-869e-1f58484b1319", get: getMessagesDatabase },
  { domain: "audit", name: "SMART_ODPADY_AUDIT", id: "5abc8fa4-c155-4bf0-9c46-2db73d6d98e0", get: getAuditDatabase },
  { domain: "archive", name: "SMART_ODPADY_ARCHIVE", id: "b10566be-ebb1-414c-beab-eac03f1a909b", get: getArchiveDatabase }
]);

function legacyDailyProbeDue(scheduledTime) {
  const scheduled = new Date(Number(scheduledTime || Date.now()));
  return scheduled.getUTCHours() === 3 && scheduled.getUTCMinutes() === 15;
}

function id(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function pageStats(db) {
  const sizeProbe = await db.prepare("SELECT 1 AS capacity_probe").all();
  const sizeBytes = Number(sizeProbe?.meta?.size_after || 0);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error("Missing D1 size");
  const pageSize = 4096;
  return {
    pageCount: Math.ceil(sizeBytes / pageSize),
    freePageCount: null,
    pageSize,
    sizeBytes
  };
}

async function priorSamples(auditDb, domain, nowIso, databaseId) {
  const result = await auditDb.prepare(`
    SELECT size_bytes AS sizeBytes, recorded_at AS recordedAt
    FROM database_capacity_snapshots
    WHERE database_domain = ?
      AND recorded_at >= ? AND recorded_at < ?
      AND database_id = ?
    ORDER BY recorded_at ASC LIMIT 110
  `).bind(domain, new Date(Date.parse(nowIso) - 86400000).toISOString(), nowIso, databaseId).all();
  return result.results || [];
}

async function indexInventory(db) {
  const result = await db.prepare(`
    SELECT name AS object_name, tbl_name AS table_name
    FROM sqlite_schema
    WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'
    ORDER BY name
    LIMIT 100
  `).all();
  return (result.results || []).map((row) => ({
    objectType: "index",
    objectName: row.object_name,
    tableName: row.table_name,
    rowCount: null,
    logicalPayloadBytes: null,
    estimateType: "d1_dbstat_unavailable"
  }));
}

// S13 records individual crossings, independently of Vistos job admission.
// Only local audit events here. A consumer must confirm delivery separately.
function crossingStatements(db, snapshot) {
  const { domain, databaseId, sizeBytes, maxBytes, recordedAt } = snapshot;
  const statements = [];
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 ||
      !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return statements;
  for (const threshold of [CAPACITY_THRESHOLDS.accelerateArchive, CAPACITY_THRESHOLDS.critical]) {
    if (sizeBytes * 100 < maxBytes * threshold) continue;
    const key = ["s13", domain, databaseId, threshold, recordedAt].join(":");
    // Run before the snapshot in the same D1 batch. The indexed last sample
    // suppresses sustained pressure, stale ticks and retries, even at midnight.
    statements.push(db.prepare(`
      INSERT INTO audit_events (id, event_type, module_key, severity, idempotency_key, detail, metadata_json, created_at)
      SELECT ?, 'database_capacity_crossing', 'database-capacity', ?, ?, ?, ?, ?
      WHERE COALESCE((
        SELECT CASE WHEN recorded_at >= ? THEN 0
                    WHEN max_bytes > 0 AND size_bytes * 100 >= max_bytes * ? THEN 0
                    ELSE 1 END
        FROM database_capacity_snapshots
        WHERE database_domain = ? AND database_id = ?
        ORDER BY recorded_at DESC, rowid DESC LIMIT 1
      ), 1) = 1
      ON CONFLICT(id) DO NOTHING
    `).bind(key, threshold === CAPACITY_THRESHOLDS.critical ? "error" : "warning", key,
      "Databáze " + domain + " dosáhla hranice " + threshold + " %.",
      JSON.stringify({ domain, threshold, sizeBytes, maxBytes }), recordedAt,
      recordedAt, threshold, domain, databaseId));
  }
  return statements;
}

async function persistSnapshot(auditDb, snapshot, objects, verifiedLimit) {
  const insert = auditDb.prepare(`
    INSERT INTO database_capacity_snapshots (
      id, database_domain, database_name, database_id, size_bytes, max_bytes,
      usage_percent, level, growth_bytes_24h, estimated_days_to_full,
      page_count, free_page_count, source, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'd1-binding-meta', ?)
  `).bind(
    snapshot.id, snapshot.domain, snapshot.name, snapshot.databaseId,
    snapshot.sizeBytes, snapshot.maxBytes, snapshot.percent, snapshot.level,
    snapshot.growthBytes24h, snapshot.estimatedDaysToFull,
    snapshot.pageCount, snapshot.freePageCount, snapshot.recordedAt
  );
  const notices = verifiedLimit ? crossingStatements(auditDb, snapshot) : [];
  if (notices.length) await auditDb.batch([...notices, insert]);
  else await insert.run();

  const statements = objects.slice(0, 100).map((object, position) => auditDb.prepare(`
    INSERT INTO database_capacity_objects (
      id, snapshot_id, object_type, object_name, table_name, row_count,
      logical_payload_bytes, size_estimate_type, rank_position, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id("capacity-object"), snapshot.id, object.objectType, object.objectName,
    object.tableName, object.rowCount, object.logicalPayloadBytes,
    object.estimateType, position + 1, JSON.stringify({ error: object.error || "" })
  ));
  if (statements.length) await auditDb.batch(statements);
}

// The jobs allowance is separate from the provider ceiling. Do not copy
// the contract, or persist a false "OK" when its measurement is unavailable.
async function jobsAllowance(env) {
  try {
    const plan = await getCoreDatabase(env).prepare(`
      SELECT json_extract(contract_json, '$.capacityEvidence.domains.audit.maxSizeBytes') AS bytes,
             json_type(contract_json, '$.capacityEvidence.autoRecovery') AS dynamic
      FROM vistos_integration_contracts
      WHERE installation = ? AND json_extract(contract_json, '$.capacityEvidence.approvedAt') IS NOT NULL
        AND json_extract(contract_json, '$.capacityEvidence.estimateEvidenceId') IS NOT NULL
      LIMIT 1
    `).bind("kaiserservis.myvistos.com").first();
    return !plan?.dynamic && Number.isSafeInteger(plan?.bytes) && plan.bytes > 1000000 &&
      plan.bytes <= 8500000000 ? plan.bytes : null;
  } catch {
    return null;
  }
}

export function auditPressure(bytes, ceiling) {
  if (!ceiling) return { band: "unverified", level: "warning" };
  const percent = bytes * 100 / ceiling;
  if (bytes + 1000000 >= ceiling) return { band: "blocked", level: "blocked" };
  if (percent >= 95) return { band: "95", level: "critical" };
  if (percent >= 90) return { band: "90", level: "critical" };
  if (percent >= 80) return { band: "80", level: "warning" };
  return { band: null, level: "ok" };
}

async function notifyPressure(db, snapshot, pressure) {
  if (!pressure.band) return;
  const day = snapshot.recordedAt.slice(0, 10);
  const key = ["vistos-audit-capacity", day, pressure.band, snapshot.maxBytes].join(":");
  const detail = pressure.band === "unverified"
    ? "Nelze ověřit limit AUDIT pro import zakázek z Vistosu."
    : pressure.band === "blocked"
      ? "Import zakázek z Vistosu nemá v AUDIT dostatečnou rezervu."
      : "AUDIT dosáhl hranice " + pressure.band + " % limitu pro import zakázek z Vistosu.";
  await db.prepare(`
    INSERT INTO audit_events (id, event_type, module_key, severity, idempotency_key, detail, metadata_json, created_at)
    VALUES (?, 'vistos_audit_capacity', 'integrations', ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `).bind(key, pressure.level === "warning" ? "warning" : "error", key, detail,
    JSON.stringify({ threshold: pressure.band, sizeBytes: snapshot.sizeBytes,
      limitBytes: pressure.band === "unverified" ? null : snapshot.maxBytes }), snapshot.recordedAt).run();
}

export async function runDatabaseCapacityMonitor(env, options = {}) {
  const recordedAt = new Date(Number(options.scheduledTime || Date.now())).toISOString();
  const legacyProbeDue = legacyDailyProbeDue(options.scheduledTime);
  const auditDb = getAuditDatabase(env);
  const results = [];

  const dedicated = env.DB_COLLECTION_ARCHIVE && env.COLLECTION_ARCHIVE_DATABASE_ID ? [{
    domain: "collection-archive", name: "SMART_ODPADY_COLLECTION_ARCHIVE",
    id: env.COLLECTION_ARCHIVE_DATABASE_ID, get: () => env.DB_COLLECTION_ARCHIVE
  }] : [];
  for (const definition of [...DATABASES, ...dedicated]) {
    if (definition.domain === "legacy" && !legacyProbeDue) {
      results.push({
        ok: true,
        skipped: true,
        domain: definition.domain,
        name: definition.name,
        reason: "legacy_daily_probe_deferred",
        recordedAt
      });
      continue;
    }
    try {
      const db = definition.get(env);
      const pages = await pageStats(db);
      const history = await priorSamples(auditDb, definition.domain, recordedAt, definition.id);
      // One UTC inventory per day. Size monitoring never aggregates payloads.
      const indexes = legacyProbeDue ? await indexInventory(db) : [];
      const samples = [...history, { recordedAt, sizeBytes: pages.sizeBytes }];
      const dedicatedArchive = definition.domain === "collection-archive";
      const audit = definition.domain === "audit";
      const allowance = audit ? await jobsAllowance(env) : null;
      const ceiling = dedicatedArchive ? COLLECTION_ARCHIVE_REFRESH_CEILING : allowance ?? undefined;
      const state = capacityState(pages.sizeBytes, ceiling);
      const pressure = audit ? auditPressure(pages.sizeBytes, allowance) : null;
      if (pressure) state.level = pressure.level;
      const projectedCeiling = dedicatedArchive ? ceiling - 6 * COLLECTION_ROUTES_REFRESH_MAX_BYTES
        : allowance ? allowance - 1000000 : undefined;
      const estimatedDaysToFull = estimateDaysToFull(samples, projectedCeiling);
      if (dedicatedArchive) {
        state.level = pages.sizeBytes >= projectedCeiling ? "blocked"
          : pages.sizeBytes >= 6_500_000_000 || (estimatedDaysToFull !== null && estimatedDaysToFull < 3) ? "critical"
          : pages.sizeBytes >= 5_500_000_000 ? "warning" : "ok";
      }
      const firstSize = Number(samples[0]?.sizeBytes || pages.sizeBytes);
      const snapshot = {
        id: id("capacity-snapshot"),
        domain: definition.domain,
        name: definition.name,
        databaseId: definition.id,
        recordedAt,
        ...pages,
        ...state,
        growthBytes24h: pages.sizeBytes - firstSize,
        estimatedDaysToFull
      };
      await persistSnapshot(auditDb, snapshot, indexes, !audit || allowance !== null);
      if (pressure) await notifyPressure(auditDb, snapshot, pressure);
      results.push({ ok: true, ...snapshot, objectCount: indexes.length,
        payloadProbeDeferred: true, indexInventoryDeferred: !legacyProbeDue, jobsCapacityBand: pressure?.band });
    } catch (error) {
      results.push({
        ok: false,
        domain: definition.domain,
        name: definition.name,
        error: String(error?.message || error)
      });
    }
  }

  return {
    status: results.every((item) => item.ok) ? "completed" : "partial_failure",
    recordedAt,
    results
  };
}

export const __test = { persistSnapshot, DATABASES, pageStats, legacyDailyProbeDue };
