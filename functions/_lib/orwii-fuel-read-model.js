import { getArchiveDatabase, getAuditDatabase } from "./databases.js";
import { fuelLocalDay, fuelPeriodRange, FUEL_TIME_ZONE } from "./fuel-calendar.js";
import { fuelIdentityAccount, loadFuelIdentityAssignments, normalizeFuelIdentityKey, orwiiFuelIdentityInput, resolveFuelIdentityAt } from "./fleet-fuel-identities.js";

const TABLE = "fleet_orwii_fuel_transactions";
const PAGE_LIMIT = 500;
const MAX_REPORT_ROWS = 100000;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const clean = value => String(value ?? "").trim();
const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

export class FuelReadError extends Error {
  constructor(message, status = 400, code = "orwii_query_invalid") { super(message); this.status = status; this.code = code; }
}

function database(env) {
  const archive = getArchiveDatabase(env, { required: false }), audit = getAuditDatabase(env, { required: false });
  if (!archive || !audit) throw new FuelReadError("Evidence tankování není dostupná.", 503, "orwii_database_missing");
  const session = db => typeof db.withSession === "function" ? db.withSession("first-primary") : db;
  return { archive: session(archive), audit: session(audit), freshArchive: () => session(archive), freshAudit: () => session(audit) };
}

function queryOptions(options = {}) {
  const period = clean(options.period || "30d").toLowerCase();
  let range;
  try { range = fuelPeriodRange(period, options.now instanceof Date ? options.now : new Date()); }
  catch { throw new FuelReadError("Neplatné období statistik PHM.", 400, "orwii_analytics_period_invalid"); }
  const status = clean(options.status || "all"), search = clean(options.search), fuelType = clean(options.fuelType || "all");
  const limit = options.limit == null || options.limit === "" ? 100 : Number(options.limit);
  const offset = options.offset == null || options.offset === "" ? 0 : Number(options.offset);
  if (!["all", "matched", "unmatched", "ambiguous"].includes(status) || search.length > 120 || fuelType.length > 120 || !Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_LIMIT || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw new FuelReadError("Neplatné filtry nebo stránkování tankování.");
  const snapshot = clean(options.snapshot);
  if (snapshot && !/^[a-f0-9]{64}$/.test(snapshot)) throw new FuelReadError("Neplatný snímek tankování.");
  return { period, range, status, search, fuelType, limit, offset, cursor: clean(options.cursor), snapshot, includePerson: options.includePerson === true };
}

function foldedSql(expression) {
  let sql = `lower(${expression})`;
  for (const [upper, lower] of [["Á", "á"], ["Č", "č"], ["Ď", "ď"], ["É", "é"], ["Ě", "ě"], ["Í", "í"], ["Ň", "ň"], ["Ó", "ó"], ["Ř", "ř"], ["Š", "š"], ["Ť", "ť"], ["Ú", "ú"], ["Ů", "ů"], ["Ý", "ý"], ["Ž", "ž"]]) sql = `replace(${sql}, '${upper}', '${lower}')`;
  return sql;
}

function conditions(query, rangeOnly = false) {
  const clauses = query.period === "all" ? ["1 = 1"] : ["occurred_at < ?"], values = query.period === "all" ? [] : [query.range.endUtc];
  if (query.range.startUtc) { clauses.push("occurred_at >= ?"); values.push(query.range.startUtc); }
  // Resolve documented identity before applying its status filter. The stored
  // legacy matcher is kept as source context, never a confirmed assignment.
  if (!rangeOnly && query.fuelType !== "all") { clauses.push("coalesce(nullif(fuel_type, ''), 'Neuvedeno') = ?"); values.push(query.fuelType); }
  if (!rangeOnly && query.search) {
    const fields = ["license_plate", "orwii_vehicle_id", "fuel_chip_id", "external_id", "fuel_type", "json_extract(source_payload_json, '$.vehicle.name')"];
    clauses.push(`(${fields.map(field => `instr(${foldedSql(`coalesce(${field}, '')`)}, ?) > 0`).join(" OR ")})`);
    const term = query.search.toLocaleLowerCase("cs-CZ");
    values.push(...fields.map(() => term));
  }
  return { sql: clauses.join(" AND "), values };
}

const COLUMNS = `external_id, occurred_at, fuel_type, liters, unit_price, total_price, odometer_km, license_plate,
  json_extract(source_payload_json, '$.vehicle.name') AS vehicle_name,
  orwii_vehicle_id, fuel_chip_id, matched_vehicle_id, match_status, match_method`;
function sourceIdentifierSql(paths) {
  const value = `coalesce(${paths.map(path => `json_extract(source_payload_json, '${path}')`).join(",")})`;
  const type = `coalesce(${paths.map(path => `nullif(json_type(source_payload_json, '${path}'), 'null')`).join(",")})`;
  return `CASE WHEN ${type} = 'text' THEN ${value} WHEN ${type} IN ('integer','real') AND ${value} BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(${value} AS INTEGER) = ${value} THEN CAST(CAST(${value} AS INTEGER) AS TEXT) ELSE NULL END`;
}
const PERSON_COLUMNS = `${sourceIdentifierSql(['$.driver.id', '$.driverId', '$.driver_id'])} AS person_external_id,
  ${sourceIdentifierSql(['$.driverIdentifierValue', '$.driverChipId', '$.driver_chip_id'])} AS person_chip_id,
  coalesce(nullif(json_extract(source_payload_json, '$.driver.name'), ''), nullif(json_extract(source_payload_json, '$.driver.fullName'), ''), nullif(trim(coalesce(json_extract(source_payload_json, '$.driver.firstName'), '') || ' ' || coalesce(json_extract(source_payload_json, '$.driver.lastName'), '')), ''), json_extract(source_payload_json, '$.driverName'), json_extract(source_payload_json, '$.driver_name')) AS person_name`;

function normalizedAggregate(row = {}) {
  const result = {};
  for (const key of ["transactionCount", "liters", "pricedCount", "pricedLiters", "matchedCount", "unmatchedCount", "ambiguousCount"]) result[key] = Number(row[key]) || 0;
  return { ...result, liters: round(result.liters), totalCost: result.pricedCount ? round(row.cost) : null,
    averageUnitPrice: result.pricedLiters > 0 ? round(Number(row.cost) / result.pricedLiters, 3) : null,
    priceCoverage: result.transactionCount ? round(result.pricedCount / result.transactionCount, 4) : 0,
    matchCoverage: result.transactionCount ? round(result.matchedCount / result.transactionCount, 4) : 0 };
}

function addAggregate(total, row) {
  total.transactionCount = (total.transactionCount || 0) + 1;
  if (row.liters != null && row.liters >= 0) total.liters = (total.liters || 0) + row.liters;
  if (row.totalPrice != null) {
    total.cost = (total.cost || 0) + row.totalPrice;
    total.pricedCount = (total.pricedCount || 0) + 1;
    if (row.liters != null && row.liters >= 0) total.pricedLiters = (total.pricedLiters || 0) + row.liters;
  }
  const status = row.matchStatus === "matched" ? "matchedCount" : row.matchStatus === "ambiguous" ? "ambiguousCount" : "unmatchedCount";
  total[status] = (total[status] || 0) + 1;
  if ([total.cost, total.liters, total.pricedLiters].some(value => value != null && !Number.isFinite(value))) throw new FuelReadError("Souhrn obsahuje neplatné množství nebo cenu.", 422, "orwii_aggregate_invalid");
}

function addGroup(groups, key, row, limit, label = key) {
  if (!key) return;
  const group = groups.get(key) || { label };
  addAggregate(group, row);
  groups.set(key, group);
  if (groups.size > limit) throw new FuelReadError("Přehled je příliš rozsáhlý. Vyberte kratší období; souhrn nebyl zkrácen.", 413, "orwii_aggregate_limit");
}

function mapTransaction(row, includePerson) {
  const number = value => value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  const identifier = value => typeof value === "string" ? clean(value) : Number.isSafeInteger(value) ? String(value) : "";
  const total = number(row.total_price), liters = number(row.liters), unitPrice = number(row.unit_price);
  return { externalId: clean(row.external_id), occurredAt: clean(row.occurred_at), fuelType: clean(row.fuel_type), liters, unitPrice,
    totalPrice: total != null && total >= 0 ? total : liters != null && unitPrice != null && liters >= 0 && unitPrice >= 0 ? liters * unitPrice : null,
    odometerKm: number(row.odometer_km), licensePlate: clean(row.license_plate), vehicleName: clean(row.vehicle_name), orwiiVehicleId: clean(row.orwii_vehicle_id), fuelChipId: clean(row.fuel_chip_id),
    legacyMatch: { vehicleId: clean(row.matched_vehicle_id), status: clean(row.match_status || "unmatched"), method: clean(row.match_method) },
    ...(includePerson ? { sourcePerson: { externalId: identifier(row.person_external_id), chipId: identifier(row.person_chip_id), name: clean(row.person_name) } } : {}) };
}

async function digest(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  if (cursor.length > 1600) throw new FuelReadError("Neplatný kurzor tankování.");
  try {
    const value = JSON.parse(atob(cursor));
    if (value.v !== 1 || !Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset > 1000000 || !/^[a-f0-9]{64}$/.test(value.snapshot) || !/^[a-f0-9]{64}$/.test(value.filter)) throw new Error("invalid");
    return value;
  } catch { throw new FuelReadError("Neplatný kurzor tankování."); }
}

async function identityState(env, accountId) {
  if (!accountId) return { available: false, assignments: [], scopeVersion: null, reason: "fuel_identity_account_not_configured" };
  try { return await loadFuelIdentityAssignments(env, { source: "orwii", accountId }); }
  catch { return { available: false, assignments: [], scopeVersion: null, reason: "fuel_identity_read_failed" }; }
}

function identityIndex(identities, includePerson) {
  const index = new Map();
  for (const assignment of identities.assignments) {
    if (assignment.status !== "confirmed" || (!includePerson && assignment.targetType !== "vehicle")) continue;
    const key = `${assignment.system}:${normalizeFuelIdentityKey(assignment.system, assignment.externalKey)}`;
    const values = index.get(key) || [];
    values.push(assignment); index.set(key, values);
  }
  return index;
}

function projectTransaction(row, query, identities, index, accountId) {
  const item = mapTransaction(row, query.includePerson);
  const input = orwiiFuelIdentityInput({ ...item, personExternalId: item.sourcePerson?.externalId, personChipId: item.sourcePerson?.chipId }, accountId);
  const candidates = new Map();
  for (const signal of input.signals) {
    const key = `${signal.system}:${normalizeFuelIdentityKey(signal.system, signal.value)}`;
    for (const assignment of index.get(key) || []) candidates.set(assignment.id, assignment);
  }
  const resolution = identities.available ? resolveFuelIdentityAt([...candidates.values()], input) : null;
  // The fuel report must not expose evidence text, actors or assignment IDs.
  const safeIdentity = value => value ? { status: value.status, targetId: value.targetId, reasons: value.reasons }
    : { status: "unavailable", targetId: null, reasons: [identities.reason] };
  const vehicleIdentity = safeIdentity(resolution?.vehicle);
  const matchStatus = vehicleIdentity.status === "matched" || vehicleIdentity.status === "ambiguous" ? vehicleIdentity.status : "unmatched";
  return { ...item, matchStatus, matchedVehicleId: vehicleIdentity.targetId || "", matchMethod: matchStatus === "matched" ? "documented_temporal" : "",
    historicalIdentityVerified: matchStatus === "matched", vehicleIdentity,
    ...(query.includePerson ? { personIdentity: safeIdentity(resolution?.person) } : {}) };
}

function checkedRows(results) {
  if (results.some(result => result?.success === false || !Array.isArray(result?.results))) throw new FuelReadError("Přehled se nepodařilo načíst celý.", 503, "orwii_read_incomplete");
  return results.map(result => result.results);
}

// Read minimal source fields in bounded keyset pages, resolve documented
// assignments, then use that same projection for totals, filters, rows and CSV.
// Revision fences reject changes across ARCHIVE, CORE and the import journal.
async function scanOrwiiFuelReport(env, options = {}, consume = null) {
  const query = queryOptions(options), where = conditions(query), rangeWhere = conditions(query, true);
  const cursor = decodeCursor(query.cursor), accountId = fuelIdentityAccount(env, "orwii");
  const selection = [accountId, query.period, query.range.from, query.range.to, query.status, query.search, query.fuelType];
  const filter = await digest([...selection, query.includePerson]);
  if (cursor && cursor.filter !== filter) throw new FuelReadError("Filtry se změnily. Načtěte seznam od začátku.", 409, "orwii_cursor_filter_changed");
  const offset = cursor?.offset ?? query.offset;
  const { archive: db, audit, freshArchive, freshAudit } = database(env);
  const latestStatement = (target = audit) => target.prepare("SELECT id, status, started_at, finished_at, requested_from, requested_to, transaction_count, error_code FROM fleet_orwii_fuel_sync_runs ORDER BY started_at DESC, id DESC LIMIT 1");
  const auditResults = checkedRows(await audit.batch([latestStatement(), audit.prepare("SELECT id, finished_at, requested_from, requested_to, transaction_count FROM fleet_orwii_fuel_sync_runs WHERE status = 'completed' ORDER BY finished_at DESC, id DESC LIMIT 1")]));
  const identities = await identityState(env, accountId), index = identityIndex(identities, query.includePerson);
  const revisionStatement = target => target.prepare("SELECT CAST(revision AS TEXT) AS revision FROM fleet_orwii_fuel_revision WHERE id=1");
  const pageStatement = last => {
    const keyset = !last ? { sql: "", values: [] } : last.occurred_at == null
      ? { sql: " AND occurred_at IS NULL AND external_id < ?", values: [last.external_id] }
      : { sql: " AND (occurred_at < ? OR (occurred_at = ? AND external_id < ?) OR occurred_at IS NULL)", values: [last.occurred_at, last.occurred_at, last.external_id] };
    return db.prepare(`SELECT ${COLUMNS}${query.includePerson ? `, ${PERSON_COLUMNS}` : ""} FROM ${TABLE} WHERE (${where.sql})${keyset.sql} ORDER BY occurred_at DESC, external_id DESC LIMIT ?`).bind(...where.values, ...keyset.values, PAGE_LIMIT);
  };
  const [metaRows, countRows, fuelTypeRows, firstPage] = checkedRows(await db.batch([
    db.prepare(`SELECT COUNT(*) AS count, MAX(updated_at) AS updatedAt, MAX(occurred_at) AS lastTransactionAt,
      (SELECT CAST(revision AS TEXT) FROM fleet_orwii_fuel_revision WHERE id = 1) AS revision,
      SUM(CASE WHEN occurred_at IS NULL OR trim(occurred_at) = '' OR julianday(occurred_at) IS NULL THEN 1 ELSE 0 END) AS unknownDateCount FROM ${TABLE}`),
    db.prepare(`SELECT COUNT(*) AS count FROM ${TABLE} WHERE ${where.sql}`).bind(...where.values),
    db.prepare(`SELECT DISTINCT coalesce(nullif(fuel_type, ''), 'Neuvedeno') AS value FROM ${TABLE} WHERE ${rangeWhere.sql} ORDER BY value LIMIT 1001`).bind(...rangeWhere.values),
    pageStatement(null)
  ]));
  const latest = auditResults[0][0] || null, success = auditResults[1][0] || null, meta = metaRows[0] || {};
  if (!/^\d+$/.test(String(meta.revision ?? ""))) throw new FuelReadError("Evidence vyžaduje dokončení migrace pro bezpečné stránkování.", 503, "orwii_revision_missing");
  const sourceCount = Number(countRows[0]?.count);
  if (!Number.isSafeInteger(sourceCount) || sourceCount < 0) throw new FuelReadError("Počet tankování není ověřený.", 503, "orwii_read_incomplete");
  if (sourceCount > MAX_REPORT_ROWS || fuelTypeRows.length > 1000) throw new FuelReadError("Přehled je příliš rozsáhlý. Vyberte kratší období; souhrn nebyl zkrácen.", 413, "orwii_aggregate_limit");
  // The snapshot includes the selection but not personal visibility, so an
  // authorized export can reproduce the visible selection without person data.
  const snapshot = await digest([selection, meta.revision, meta.count, meta.updatedAt, latest?.id, latest?.status, latest?.finished_at, identities.available, identities.scopeVersion, identities.reason]);
  if ((cursor && cursor.snapshot !== snapshot) || (query.snapshot && query.snapshot !== snapshot)) throw new FuelReadError("Evidence se během procházení změnila. Obnovte seznam.", 409, "orwii_snapshot_changed");
  const aggregate = {}, vehicles = new Map(), days = new Map(), products = new Map(), hours = new Set(), recentTransactions = [];
  let page = firstPage, scanned = 0, bytes = 0;
  while (page.length) {
    for (const row of page) {
      scanned++;
      bytes += new TextEncoder().encode(JSON.stringify(row)).length;
      if (scanned > MAX_REPORT_ROWS || bytes > MAX_SCAN_BYTES) throw new FuelReadError("Přehled je příliš rozsáhlý. Vyberte kratší období; souhrn nebyl zkrácen.", 413, "orwii_aggregate_limit");
      const item = projectTransaction(row, query, identities, index, accountId);
      if (query.status !== "all" && item.matchStatus !== query.status) continue;
      const position = aggregate.transactionCount || 0;
      if (position >= offset && recentTransactions.length < query.limit) recentTransactions.push(item);
      addAggregate(aggregate, item);
      addGroup(products, item.fuelType || "Neuvedeno", item, 1000);
      const day = fuelLocalDay(item.occurredAt);
      addGroup(days, day, item, 20000);
      if (day) { hours.add(item.occurredAt.slice(0, 13)); if (hours.size > 20000) throw new FuelReadError("Přehled je příliš rozsáhlý. Vyberte kratší období.", 413, "orwii_aggregate_limit"); }
      if (item.matchStatus === "matched") addGroup(vehicles, item.matchedVehicleId, item, 5000, item.licensePlate ? `${item.licensePlate} · ${item.matchedVehicleId}` : item.matchedVehicleId);
      if (consume) consume(item);
    }
    if (page.length < PAGE_LIMIT) break;
    const next = checkedRows(await db.batch([pageStatement(page.at(-1)), revisionStatement(db)]));
    if (next[1][0]?.revision !== String(meta.revision)) throw new FuelReadError("Evidence se během procházení změnila. Obnovte seznam.", 409, "orwii_snapshot_changed");
    page = next[0];
  }
  const revisionAfter = await revisionStatement(freshArchive()).first();
  const auditAfter = checkedRows([await latestStatement(freshAudit()).all()])[0][0] || null;
  const identitiesAfter = await identityState(env, accountId);
  if (revisionAfter?.revision !== String(meta.revision) || JSON.stringify(latest) !== JSON.stringify(auditAfter)
    || identities.available !== identitiesAfter.available || identities.scopeVersion !== identitiesAfter.scopeVersion || identities.reason !== identitiesAfter.reason) {
    throw new FuelReadError("Evidence se během procházení změnila. Obnovte seznam.", 409, "orwii_snapshot_changed");
  }
  if (scanned !== sourceCount) throw new FuelReadError("Přehled se nepodařilo načíst celý.", 503, "orwii_read_incomplete");
  const summary = normalizedAggregate(aggregate), hasMore = offset + recentTransactions.length < summary.transactionCount;
  const groups = values => [...values].map(([key, value]) => ({ key, label: value.label, ...normalizedAggregate(value) }));
  const successAge = success?.finished_at ? (options.now instanceof Date ? options.now.getTime() : Date.now()) - Date.parse(success.finished_at) : null;
  return {
    apiStatus: "ready", mode: "cloud-scheduled-sync", period: query.period, range: { from: query.range.from, to: query.range.to }, timeZone: FUEL_TIME_ZONE,
    filters: { search: query.search, status: query.status, fuelType: query.fuelType }, summary,
    byVehicle: groups(vehicles).sort((a, b) => Number(b.totalCost || 0) - Number(a.totalCost || 0) || b.liters - a.liters || a.key.localeCompare(b.key)),
    byDay: groups(days).sort((a, b) => a.key.localeCompare(b.key)), byFuelType: groups(products).sort((a, b) => b.liters - a.liters || a.key.localeCompare(b.key)), fuelTypes: fuelTypeRows.map(row => row.value),
    recentTransactions,
    identityAvailability: { available: identities.available, reason: identities.reason },
    pagination: { offset, limit: query.limit, total: summary.transactionCount, hasMore, snapshot, nextCursor: hasMore ? btoa(JSON.stringify({ v: 1, offset: offset + recentTransactions.length, filter, snapshot })) : null },
    freshness: { lastSuccessAt: success?.finished_at || null, coveredFrom: success?.requested_from || null, coveredTo: success?.requested_to || null, lastTransactionAt: meta.lastTransactionAt || null,
      lastRunStatus: latest?.status || "unknown", lastErrorCode: latest?.status === "error" ? clean(latest.error_code) || "orwii_sync_failed" : null,
      stale: successAge == null || !Number.isFinite(successAge) || successAge < 0 || successAge > 2 * 60 * 60 * 1000, syncInProgress: latest?.status === "running" },
    generatedAt: (options.now instanceof Date ? options.now : new Date()).toISOString(),
    dataQuality: { unknownDateCount: Number(meta.unknownDateCount) || 0, unknownDatesIncluded: query.period === "all" },
    dataRules: { companyTotals: "filtered_valid_transactions", vehicleTotals: "confirmed_temporal_identity_only", legacyMatches: "separate_unverified_source_projection", priceSemantics: "orwii_transaction_value_not_verified_accounting_cost", currency: "CZK", timeZone: FUEL_TIME_ZONE, readConsistency: "bounded_archive_pages_with_source_audit_and_identity_fences" }
  };
}

export async function readOrwiiFuelReport(env, options = {}) {
  return scanOrwiiFuelReport(env, options);
}

export async function readOrwiiFuelTransactions(env, options = {}) {
  const report = await readOrwiiFuelReport(env, typeof options === "object" && options !== null ? options : { period: "all", limit: options || 100 });
  return { ...report, transactions: report.recentTransactions };
}

export async function readOrwiiFuelHealth(env, now = new Date()) {
  const { archive, audit } = database(env);
  const auditRows = await audit.batch([
    audit.prepare("SELECT status, started_at, finished_at, error_code FROM fleet_orwii_fuel_sync_runs ORDER BY started_at DESC, id DESC LIMIT 1"),
    audit.prepare("SELECT finished_at, requested_from, requested_to, transaction_count FROM fleet_orwii_fuel_sync_runs WHERE status = 'completed' ORDER BY finished_at DESC, id DESC LIMIT 1")
  ]);
  const mirror = await archive.prepare(`SELECT COUNT(*) AS count, MAX(occurred_at) AS lastTransactionAt FROM ${TABLE}`).first();
  if (auditRows.some(result => result.success === false) || !mirror) throw new FuelReadError("Stav importu není dostupný.", 503, "orwii_health_unavailable");
  const latest = auditRows[0]?.results?.[0], success = auditRows[1]?.results?.[0];
  const age = success?.finished_at ? now.getTime() - Date.parse(success.finished_at) : null;
  return { lastSuccessAt: success?.finished_at || null, coveredFrom: success?.requested_from || null, coveredTo: success?.requested_to || null,
    lastTransactionAt: mirror?.lastTransactionAt || null, storedTransactions: Number(mirror?.count || 0), lastRunStatus: latest?.status || "unknown",
    lastErrorCode: latest?.status === "error" ? clean(latest.error_code) || "orwii_sync_failed" : null,
    stale: age == null || !Number.isFinite(age) || age < 0 || age > 2 * 60 * 60 * 1000, syncInProgress: latest?.status === "running", timeZone: FUEL_TIME_ZONE };
}

export function fuelCsvCell(value) {
  let text = String(value ?? "");
  if (/^[\s\uFEFF]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export async function exportOrwiiFuelCsv(env, options = {}) {
  const query = { ...options, offset: 0, cursor: "", limit: PAGE_LIMIT };
  const header = ["ID", "Čas UTC", "Den Europe/Prague", "SPZ zdroje", "Název ve zdroji", "Produkt", "Litry", "Cena za litr CZK", "Hodnota ORWII CZK", "Původní uložená shoda", "Původní ID vozidla", "Potvrzení časové identity", "Potvrzené ID vozidla"];
  const lines = [header.map(fuelCsvCell).join(";")], seen = new Set(), sums = new Map();
  let bytes = new TextEncoder().encode(lines[0]).length + 5;
  const report = await scanOrwiiFuelReport(env, query, row => {
    if (seen.has(row.externalId)) throw new FuelReadError("Evidence se během exportu změnila. Export zopakujte.", 409, "orwii_snapshot_changed");
    seen.add(row.externalId);
    const key = row.fuelType || "Neuvedeno", sum = sums.get(key) || { count: 0, liters: 0, cost: 0, priced: 0 };
    sum.count++; if (row.liters != null && row.liters >= 0) sum.liters += row.liters;
    if (row.totalPrice != null) { sum.cost += row.totalPrice; sum.priced++; }
    sums.set(key, sum);
    const line = [row.externalId, row.occurredAt, fuelLocalDay(row.occurredAt), row.licensePlate, row.vehicleName, row.fuelType, row.liters, row.unitPrice, row.totalPrice, row.legacyMatch.status, row.legacyMatch.vehicleId, row.vehicleIdentity?.status, row.vehicleIdentity?.targetId].map(fuelCsvCell).join(";");
    bytes += new TextEncoder().encode(line).length + 2;
    if (bytes > 8 * 1024 * 1024) throw new FuelReadError("Export přesahuje 8 MiB. Vyberte kratší období.", 413, "orwii_export_too_large");
    lines.push(line);
  });
  if (report.freshness.syncInProgress) throw new FuelReadError("Právě probíhá synchronizace. Export zkuste po jejím dokončení.", 409, "orwii_sync_in_progress");
  if (seen.size !== report.pagination.total) throw new FuelReadError("Počet exportovaných tankování nesouhlasí s přehledem.", 409, "orwii_export_count_mismatch");
  for (const product of report.byFuelType) {
    const sum = sums.get(product.key);
    if (!sum || sum.count !== product.transactionCount || round(sum.liters) !== product.liters || (sum.priced ? round(sum.cost) : null) !== product.totalCost) throw new FuelReadError("Kontrolní součty exportu nesouhlasí s přehledem.", 409, "orwii_export_totals_mismatch");
  }
  return { csv: `\uFEFF${lines.join("\r\n")}\r\n`, count: seen.size, summary: report.summary, snapshot: report.pagination.snapshot };
}
