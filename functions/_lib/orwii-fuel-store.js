import { getModuleDatabase } from "./databases.js";
import { fuelLocalDay } from "./fuel-calendar.js";
import { readOrwiiFuelReport, readOrwiiFuelTransactions } from "./orwii-fuel-read-model.js";
import { loadFleetVehiclesWithAssignments } from "./fleet-vehicles-store.js";
import {
  loadFleetVehiclesFromAliases,
  persistMatchedOrwiiAliases
} from "./fleet-vehicle-aliases.js";
import { licensePlateKey, normalizeLicensePlate, vehicleLicensePlateValue } from "../../src/data/licensePlate.js";
import { normalizeOrwiiPerson } from "./fleet-fuel-identities.js";

const ORWII_API_BASE_URL = "https://api007.orwii.com:7080";
const SOURCE_WINDOW_LIMIT = 2_000;
const MAX_SOURCE_REQUESTS = 120;
const MAX_SYNC_DAYS = 7;
const SYNC_LOOKBACK_DAYS = 3;
const INITIAL_SYNC_LOOKBACK_DAYS = 31;
const SYNC_RUNNER_NAME = "orwii-fuel-cloud-sync";
const SYNC_RULE_ID = "fleet-orwii-automatic-matching-phase1b";

export class OrwiiFuelStoreError extends Error {
  constructor(message, status = 400, code = "orwii_fuel_error") { super(message); this.status = status; this.code = code; }
}

function cleanString(value) { return String(value ?? "").trim(); }
function numberValue(value) {
  if (value === null || value === undefined || cleanString(value) === "") return null;
  const parsed = Number(String(value).replace(",", "."));
  return Number.isFinite(parsed) ? parsed : null;
}
function database(env, required = false) {
  const db = getModuleDatabase(env, { moduleName: "orwii-fuel-store", allowedDomains: ["archive","audit","core"], defaultDomain: "archive", required: false });
  if (!db && required) throw new OrwiiFuelStoreError("D1 databáze není nastavená. Přidejte binding DB_ARCHIVE / DB_AUDIT / DB_CORE a spusťte migraci 0033_create_orwii_fuel_sync.sql.", 503, "orwii_database_missing");
  return db;
}
function apiConfig(env = {}) {
  const baseUrl = cleanString(env.ORWII_API_BASE_URL || ORWII_API_BASE_URL).replace(/\/+$/, "");
  const username = cleanString(env.ORWII_API_USERNAME);
  const password = cleanString(env.ORWII_API_PASSWORD);
  return { baseUrl, username, password, configured: Boolean(baseUrl && username && password) };
}
export function orwiiFuelStatus(env = {}) {
  const config = apiConfig(env);
  return {
    apiStatus: config.configured ? "ready" : "off",
    configured: config.configured,
    mode: "cloud-scheduled-sync",
    automation: config.configured ? "scheduled" : "off",
    runner: SYNC_RUNNER_NAME,
    schedule: "17 * * * *",
    message: config.configured
      ? "ORWII přístup je nastavený pro cloudovou hodinovou synchronizaci přes krátkodobý Bearer token. Náhled zůstává read-only."
      : "ORWII přístup není nastavený. Doplňte Cloudflare secrets ORWII_API_USERNAME a ORWII_API_PASSWORD; hodnoty nepatří do frontendu ani repozitáře."
  };
}
function dateValue(value, label) {
  const result = cleanString(value);
  if (!result) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) throw new OrwiiFuelStoreError(`${label} musí být ve formátu RRRR-MM-DD.`, 400, "orwii_date_invalid");
  return result;
}
function transactionRows(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ["transactions", "items", "data", "results", "rows"]) if (Array.isArray(payload?.[key])) return payload[key];
  throw new OrwiiFuelStoreError("Odpověď ORWII neobsahuje rozpoznatelný seznam tankování. Nastavte kontrakt endpointu podle dokumentace ORWII.", 422, "orwii_response_shape_unknown");
}
function pick(row, keys) { for (const key of keys) { const value = row?.[key]; if (value !== undefined && value !== null && cleanString(value)) return value; } return ""; }
export function normalizeOrwiiFuelTransaction(row = {}, index = 0) {
  const externalId = cleanString(pick(row, ["id", "transactionId", "transaction_id", "uuid", "receiptId", "receipt_id"]));
  if (!externalId) throw new OrwiiFuelStoreError(`Řádek ${index + 1} z ORWII nemá unikátní ID transakce.`, 422, "orwii_transaction_id_missing");
  const fromMilliseconds = numberValue(row.from);
  const timestamp = fromMilliseconds ? new Date(fromMilliseconds).toISOString() : cleanString(pick(row, ["timestamp", "dateTime", "datetime", "occurredAt", "occurred_at", "createdAt", "created_at", "date"]));
  const liters = numberValue(row.volumeInLitres ?? pick(row, ["liters", "volume", "quantity", "amountLiters", "amount_liters"]));
  const fuelType = cleanString(row.productType?.name || row.productType?.productType || pick(row, ["fuelType", "fuel_type", "product", "productName", "fuel"]));
  const licensePlate = normalizeLicensePlate(row.vehicle?.registrationNumber || pick(row, ["licensePlate", "license_plate", "plate", "vehiclePlate", "vehicle_plate"]));
  const vehicleExternalId = cleanString(row.vehicle?.id || pick(row, ["vehicleId", "vehicle_id", "vehicleExternalId", "vehicle_external_id"]));
  const chipId = cleanString(row.vehicleIdentifierValue || pick(row, ["chipId", "chip_id", "cardId", "card_id", "rfid", "tagId", "tag_id"]));
  const rawOdometer = numberValue(row.vehicle?.currentCounterState ?? pick(row, ["odometerKm", "odometer_km", "odometer", "mileage"]));
  const odometerKm = row.vehicle?.counterType === "OdometerInMeters" && rawOdometer !== null ? rawOdometer / 1000 : rawOdometer;
  const unitPrice = numberValue(row.pricePerUnit?.value ?? pick(row, ["unitPrice", "unit_price", "pricePerLiter", "price_per_liter"]));
  const totalPrice = numberValue(row.price?.value ?? pick(row, ["totalPrice", "total_price", "amount", "total"]));
  return { externalId, timestamp, liters, fuelType, licensePlate, vehicleExternalId, chipId, ...normalizeOrwiiPerson(row), odometerKm, unitPrice, totalPrice, raw: row };
}
function vehicleId(vehicle = {}) { return cleanString(vehicle.id || vehicle.vehicleId || vehicle.tcarsVehicleId); }
function normalizedChip(value) { return cleanString(value).toLowerCase().replace(/[^a-z0-9]/g, ""); }
function uniqueVehicles(vehicles = []) {
  const result = new Map();
  for (const vehicle of vehicles) {
    const id = vehicleId(vehicle);
    if (id && !result.has(id)) result.set(id, vehicle);
  }
  return [...result.values()];
}
export function matchFuelTransactionToVehicle(transaction, vehicles = []) {
  const byExternalId = transaction.vehicleExternalId ? uniqueVehicles(vehicles.filter((vehicle) => {
    const aliases = [vehicle.orwiiVehicleId, vehicle.orwii_vehicle_id, ...(Array.isArray(vehicle.orwiiVehicleIds) ? vehicle.orwiiVehicleIds : [])]
      .map(cleanString)
      .filter(Boolean);
    return aliases.includes(transaction.vehicleExternalId);
  })) : [];
  const chip = normalizedChip(transaction.chipId);
  const byChip = chip ? uniqueVehicles(vehicles.filter((vehicle) => {
    const aliases = [vehicle.fuelChipId, vehicle.fuel_chip_id, ...(Array.isArray(vehicle.fuelChipIds) ? vehicle.fuelChipIds : [])]
      .map(normalizedChip)
      .filter(Boolean);
    return aliases.includes(chip);
  })) : [];
  const plate = licensePlateKey(transaction.licensePlate);
  const byPlate = plate ? uniqueVehicles(vehicles.filter((vehicle) => licensePlateKey(normalizeLicensePlate(vehicleLicensePlateValue(vehicle))) === plate)) : [];
  const candidates = [...new Set([...byExternalId, ...byChip, ...byPlate].map(vehicleId).filter(Boolean))];
  const anyAmbiguousSignal = [byExternalId, byChip, byPlate].some((matches) => matches.length > 1);
  if (candidates.length !== 1 || anyAmbiguousSignal) {
    return { status: candidates.length || anyAmbiguousSignal ? "ambiguous" : "unmatched", method: "", vehicleId: "", candidates };
  }
  const matchedVehicleId = candidates[0];
  // Current Vistos/ORWII candidates without historical confirmation must not
  // acquire a permanent match solely from today's plate or chip holder.
  const selected = vehicles.filter(item => vehicleId(item) === matchedVehicleId);
  if (selected.length && selected.every(item => item.candidateOnly === true)) {
    return { status: "unmatched", method: "", vehicleId: "", candidates, reason: "historical_identity_evidence_required" };
  }
  if (byExternalId.some((vehicle) => vehicleId(vehicle) === matchedVehicleId)) {
    return { status: "matched", method: "orwii_vehicle_id", vehicleId: matchedVehicleId };
  }
  if (byChip.some((vehicle) => vehicleId(vehicle) === matchedVehicleId)) {
    return { status: "matched", method: "fuel_chip_id", vehicleId: matchedVehicleId };
  }
  return { status: "matched", method: "license_plate", vehicleId: matchedVehicleId };
}
function asUnixMilliseconds(date, endOfDay = false) {
  const value = new Date(`${date}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`).getTime();
  if (!Number.isFinite(value)) throw new OrwiiFuelStoreError("Datum se nepodařilo převést pro ORWII.", 400, "orwii_date_invalid");
  return String(value);
}
async function sourceFetch(url, init, budget) {
  if (!budget) return fetch(url, init);
  const remaining = budget.deadline - Date.now();
  if (remaining <= 0 || ++budget.requests > 14) throw new OrwiiFuelStoreError('Kontrola staršího okna překročila bezpečný čas nebo počet požadavků.', 503, 'orwii_history_review_budget_exceeded');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(8000, remaining));
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const reader = response.body?.getReader(), parts = [];
    let bytes = 0;
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength; budget.bytes += value.byteLength;
        if (bytes > 2 * 1024 * 1024 || budget.bytes > 8 * 1024 * 1024 || Date.now() >= budget.deadline) {
          await reader.cancel();
          throw new OrwiiFuelStoreError('Zdrojové okno překročilo bezpečný objem nebo čas kontroly.', 503, 'orwii_history_review_budget_exceeded');
        }
        parts.push(value);
      }
    }
    const body = new Uint8Array(bytes); let offset = 0;
    for (const part of parts) { body.set(part, offset); offset += part.byteLength; }
    return new Response(bytes ? body : null, { status: response.status, headers: response.headers });
  } catch (error) {
    if (controller.signal.aborted) throw new OrwiiFuelStoreError('Zdroj ORWII překročil čas pro kontrolu staršího okna.', 503, 'orwii_history_review_source_timeout');
    throw error;
  } finally { clearTimeout(timer); }
}
async function fetchOrwiiBearerToken(config, budget) {
  let response;
  try {
    response = await sourceFetch(`${config.baseUrl}/getShortLivedToken`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: config.username, password: config.password }).toString()
    }, budget);
  } catch (error) {
    if (budget && error instanceof OrwiiFuelStoreError) throw error;
    if (budget) throw new OrwiiFuelStoreError('ORWII token API není dostupné.', 502, 'orwii_token_unreachable');
    throw new OrwiiFuelStoreError(`ORWII token API není dostupné: ${cleanString(error?.message) || "chyba sítě"}.`, 502, "orwii_token_unreachable");
  }
  if (!response.ok) throw new OrwiiFuelStoreError(`ORWII token API vrátilo HTTP ${response.status}.`, 502, "orwii_token_http_error");
  let payload;
  try { payload = await response.json(); } catch { throw new OrwiiFuelStoreError("ORWII token API nevrátilo platný JSON.", 502, "orwii_token_json_invalid"); }
  const token = cleanString(payload?.token);
  if (!token) throw new OrwiiFuelStoreError("ORWII token API nevrátilo přístupový token.", 502, "orwii_token_missing");
  return token;
}
async function fetchOrwiiJson(config, token, path, params = {}, budget) {
  const url = new URL(`${config.baseUrl}${path}`);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  let response;
  try { response = await sourceFetch(url, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, budget); }
  catch (error) {
    if (budget && error instanceof OrwiiFuelStoreError) throw error;
    throw new OrwiiFuelStoreError(budget ? 'ORWII API není dostupné.' : `ORWII API není dostupné: ${cleanString(error?.message) || "chyba sítě"}.`, 502, "orwii_unreachable");
  }
  if (!response.ok) throw new OrwiiFuelStoreError(`ORWII API vrátilo HTTP ${response.status}.`, 502, "orwii_http_error");
  let payload;
  try { payload = await response.json(); } catch { throw new OrwiiFuelStoreError("ORWII API nevrátilo platný JSON.", 502, "orwii_json_invalid"); }
  if (budget && !Array.isArray(payload) && payload && (payload.success === false || payload.ok === false || payload.error
    || (Array.isArray(payload.errors) && payload.errors.length) || ['error', 'failed', 'failure'].includes(cleanString(payload.status).toLowerCase()))) {
    throw new OrwiiFuelStoreError('ORWII v odpovědi oznámilo chybu zdroje.', 502, 'orwii_source_error');
  }
  return payload;
}
async function fetchTransactions(env, { from = "", to = "", historyBudget } = {}) {
  const config = apiConfig(env);
  if (!config.configured) throw new OrwiiFuelStoreError(orwiiFuelStatus(env).message, 503, "orwii_not_configured");
  if (!from || !to) throw new OrwiiFuelStoreError("Pro ORWII vyplňte datum od i do.", 400, "orwii_date_range_required");
  const token = await fetchOrwiiBearerToken(config, historyBudget);
  const stationPayload = await fetchOrwiiJson(config, token, "/getFillingStations", {}, historyBudget);
  const stations = transactionRows(stationPayload);
  if (!stations.length) throw new OrwiiFuelStoreError("ORWII nevrátilo žádnou čerpací stanici. Úplnost nelze potvrdit.", 422, "orwii_stations_empty");
  const stationCount = Number(stationPayload?.totalCount ?? stationPayload?.recordsTotal ?? stationPayload?.total);
  if (historyBudget && (stationPayload?.hasMore === true || (Number.isFinite(stationCount) && stationCount > stations.length))) {
    throw new OrwiiFuelStoreError('ORWII nevrátilo úplný seznam stanic pro historickou kontrolu.', 422, 'orwii_stations_incomplete');
  }
  const collected = new Map();
  let requests = 0;
  async function readWindow(stationId, start, end) {
    if (++requests > (historyBudget ? 12 : MAX_SOURCE_REQUESTS)) throw new OrwiiFuelStoreError("Dávka ORWII překročila bezpečný počet dotazů. Období nebylo potvrzeno.", 503, "orwii_window_budget_exceeded");
    const payload = await fetchOrwiiJson(config, token, "/getRefuellings", { fillingStationId: stationId, from: String(start), to: String(end) }, historyBudget);
    const rows = transactionRows(payload);
    const declaredTotal = Number(payload?.totalCount ?? payload?.recordsTotal ?? payload?.total);
    const incomplete = rows.length >= SOURCE_WINDOW_LIMIT || payload?.hasMore === true || (Number.isFinite(declaredTotal) && declaredTotal > rows.length);
    if (incomplete) {
      if (end - start < 60_000) throw new OrwiiFuelStoreError("Úplnost odpovědi ORWII nelze potvrdit ani v minutovém okně.", 422, "orwii_window_incomplete");
      const middle = Math.floor((start + end) / 2);
      await readWindow(stationId, start, middle);
      await readWindow(stationId, middle + 1, end);
      return;
    }
    for (const row of rows) {
      const normalized = normalizeOrwiiFuelTransaction(row);
      const timestamp = Date.parse(normalized.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp > end) throw new OrwiiFuelStoreError("ORWII vrátilo transakci mimo požadované časové okno.", 422, "orwii_window_filter_not_applied");
      const existing = collected.get(normalized.externalId);
      const fingerprint = JSON.stringify({ ...normalized, raw: undefined });
      if (existing && existing.fingerprint !== fingerprint) throw new OrwiiFuelStoreError("Stejné ORWII ID má v jedné dávce rozdílné hodnoty.", 422, "orwii_transaction_id_conflict");
      collected.set(normalized.externalId, { row, fingerprint });
      if (historyBudget && collected.size > 2000) throw new OrwiiFuelStoreError('Starší okno obsahuje příliš mnoho řádků pro omezenou kontrolu.', 422, 'orwii_history_review_row_limit');
    }
  }
  const start = Number(asUnixMilliseconds(from));
  const end = Number(asUnixMilliseconds(to, true));
  for (const station of stations) {
    if (station?.id === undefined || station?.id === null || !cleanString(station.id)) throw new OrwiiFuelStoreError("ORWII stanice nemá ID.", 422, "orwii_station_id_missing");
    for (let day = start; day <= end; day += 86_400_000) await readWindow(station.id, day, Math.min(day + 86_400_000 - 1, end));
  }
  return [...collected.values()].map(({ row }) => row);
}
export async function fetchOrwiiFuelHistoryWindow(env, { day, deadline } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '') || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new OrwiiFuelStoreError('Neplatný den historické kontroly.', 400, 'orwii_history_review_date_invalid');
  const bound = Number(deadline);
  if (!Number.isFinite(bound) || bound <= Date.now()) throw new OrwiiFuelStoreError('Na kontrolu staršího okna nezbývá čas.', 503, 'orwii_history_review_budget_exceeded');
  return fetchTransactions(env, { from: day, to: day, historyBudget: { deadline: Math.min(bound, Date.now() + 30000), requests: 0, bytes: 0 } });
}
export async function previewOrwiiFuelTransactions(env, user, input = {}) {
  const from = dateValue(input.from, "Datum od"); const to = dateValue(input.to, "Datum do");
  if (from && to && from > to) throw new OrwiiFuelStoreError("Datum od nesmí být po datu do.", 400, "orwii_date_range_invalid");
  const [rows, fleet] = await Promise.all([fetchTransactions(env, { from, to }), loadFleetVehiclesWithAssignments(env, user)]);
  const transactions = rows.map((row, index) => { const transaction = normalizeOrwiiFuelTransaction(row, index); return { ...transaction, match: matchFuelTransactionToVehicle(transaction, fleet.vehicles || []) }; });
  const summary = transactions.reduce((result, item) => { result.total += 1; result[item.match.status] = (result[item.match.status] || 0) + 1; return result; }, { total: 0, matched: 0, unmatched: 0, ambiguous: 0 });
  return { apiStatus: "ready", mode: "manual-read-only-preview", from, to, summary, transactions };
}
export async function listOrwiiFuelTransactions(env, options = {}) {
  return readOrwiiFuelTransactions(env, options);
}

const ORWII_FUEL_ANALYTICS_PERIODS = new Set(["today", "7d", "30d", "12m", "all"]);

function analyticsPeriod(value) {
  const period = cleanString(value || "30d").toLowerCase();
  if (!ORWII_FUEL_ANALYTICS_PERIODS.has(period)) {
    throw new OrwiiFuelStoreError("Neplatné období statistik PHM.", 400, "orwii_analytics_period_invalid");
  }
  return period;
}

function utcDateDaysAgo(days, now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days)).toISOString().slice(0, 10);
}

function analyticsRange(period, now = new Date()) {
  const to = utcDateDaysAgo(0, now);
  if (period === "all") return { from: "", to };
  const days = period === "today" ? 0 : period === "7d" ? 6 : period === "12m" ? 364 : 29;
  return { from: utcDateDaysAgo(days, now), to };
}

function finiteNumber(value) {
  if (value === null || value === undefined || cleanString(value) === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function transactionCost(row = {}) {
  const total = finiteNumber(row.total_price);
  if (total !== null && total >= 0) return total;
  const liters = finiteNumber(row.liters);
  const unitPrice = finiteNumber(row.unit_price);
  return liters !== null && liters >= 0 && unitPrice !== null && unitPrice >= 0 ? liters * unitPrice : null;
}

function rounded(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function fuelAggregate(rows = []) {
  const result = {
    transactionCount: 0,
    liters: 0,
    totalCost: 0,
    pricedCount: 0,
    pricedLiters: 0,
    matchedCount: 0,
    unmatchedCount: 0,
    ambiguousCount: 0
  };
  for (const row of rows) {
    result.transactionCount += 1;
    const liters = finiteNumber(row.liters);
    if (liters !== null && liters >= 0) result.liters += liters;
    const cost = transactionCost(row);
    if (cost !== null) {
      result.totalCost += cost;
      result.pricedCount += 1;
      if (liters !== null && liters >= 0) result.pricedLiters += liters;
    }
    const status = cleanString(row.match_status || "unmatched").toLowerCase();
    if (status === "matched") result.matchedCount += 1;
    else if (status === "ambiguous") result.ambiguousCount += 1;
    else result.unmatchedCount += 1;
  }
  return {
    ...result,
    liters: rounded(result.liters),
    totalCost: result.pricedCount > 0 ? rounded(result.totalCost) : null,
    averageUnitPrice: result.pricedLiters > 0 ? rounded(result.totalCost / result.pricedLiters, 3) : null,
    priceCoverage: result.transactionCount > 0 ? rounded(result.pricedCount / result.transactionCount, 4) : 0,
    matchCoverage: result.transactionCount > 0 ? rounded(result.matchedCount / result.transactionCount, 4) : 0
  };
}

function groupFuelRows(rows, keyForRow, labelForRow = keyForRow) {
  const groups = new Map();
  for (const row of rows) {
    const key = cleanString(keyForRow(row));
    if (!key) continue;
    const current = groups.get(key) || { key, label: cleanString(labelForRow(row)) || key, rows: [] };
    current.rows.push(row);
    groups.set(key, current);
  }
  return [...groups.values()].map((group) => ({ key: group.key, label: group.label, ...fuelAggregate(group.rows) }));
}

export function buildOrwiiFuelAnalytics(rows = [], options = {}) {
  const transactions = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row === "object");
  const summary = fuelAggregate(transactions);
  const matchedRows = transactions.filter((row) => cleanString(row.match_status).toLowerCase() === "matched" && cleanString(row.matched_vehicle_id));
  const byVehicle = groupFuelRows(
    matchedRows,
    (row) => row.matched_vehicle_id,
    (row) => row.license_plate || row.matched_vehicle_id
  ).sort((left, right) => Number(right.totalCost || 0) - Number(left.totalCost || 0) || right.liters - left.liters);
  const byDay = groupFuelRows(
    transactions,
    (row) => fuelLocalDay(row.occurred_at)
  ).sort((left, right) => left.key.localeCompare(right.key));
  const byFuelType = groupFuelRows(
    transactions,
    (row) => row.fuel_type || "Neuvedeno"
  ).sort((left, right) => right.liters - left.liters);
  const recentTransactions = transactions.map((row) => ({
    externalId: cleanString(row.external_id),
    occurredAt: cleanString(row.occurred_at),
    fuelType: cleanString(row.fuel_type),
    liters: finiteNumber(row.liters),
    unitPrice: finiteNumber(row.unit_price),
    totalPrice: transactionCost(row),
    odometerKm: finiteNumber(row.odometer_km),
    licensePlate: cleanString(row.license_plate),
    vehicleName: cleanString(row.vehicle_name),
    orwiiVehicleId: cleanString(row.orwii_vehicle_id),
    fuelChipId: cleanString(row.fuel_chip_id),
    matchedVehicleId: cleanString(row.matched_vehicle_id),
    matchStatus: cleanString(row.match_status || "unmatched"),
    matchMethod: cleanString(row.match_method)
  }));
  return {
    apiStatus: "ready",
    mode: "cloud-scheduled-sync",
    period: cleanString(options.period || "30d"),
    range: options.range || null,
    summary,
    byVehicle,
    byDay,
    byFuelType,
    recentTransactions,
    generatedAt: new Date().toISOString(),
    dataRules: {
      companyTotals: "all_valid_transactions",
      vehicleTotals: "matched_only",
      costPerKm: "requires_verified_same_period_mileage",
      priceSemantics: "orwii_transaction_value_not_verified_accounting_cost",
      currency: "CZK"
    }
  };
}

export async function getOrwiiFuelAnalytics(env, options = {}) {
  return readOrwiiFuelReport(env, options);
}

function randomId(prefix) {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${suffix}`;
}

function isoDateDaysAgo(days, now = new Date()) {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days));
  return date.toISOString().slice(0, 10);
}

export function orwiiFuelSyncRange(previous, now = new Date(), recoveryFrom = "") {
  if (!Number.isFinite(now.getTime())) throw new OrwiiFuelStoreError("Neplatný čas synchronizace.", 400, "orwii_sync_time_invalid");
  const today = isoDateDaysAgo(0, now);
  const checkpoint = cleanString(previous?.requested_to);
  if (checkpoint && (!/^\d{4}-\d{2}-\d{2}$/.test(checkpoint) || !Number.isFinite(Date.parse(checkpoint)))) throw new OrwiiFuelStoreError("Neplatný potvrzený checkpoint ORWII.", 422, "orwii_checkpoint_invalid");
  const floor = dateValue(recoveryFrom, "Začátek obnovy");
  if (floor && (!Number.isFinite(Date.parse(floor)) || floor > today)) throw new OrwiiFuelStoreError("Neplatný začátek obnovy ORWII.", 400, "orwii_recovery_date_invalid");
  let from = checkpoint
    ? isoDateDaysAgo(SYNC_LOOKBACK_DAYS, new Date(checkpoint + "T00:00:00.000Z"))
    : (floor || isoDateDaysAgo(INITIAL_SYNC_LOOKBACK_DAYS, now));
  if (floor && from < floor) from = floor;
  if (from > today) throw new OrwiiFuelStoreError("Checkpoint ORWII je v budoucnosti.", 422, "orwii_checkpoint_invalid");
  const boundedTo = isoDateDaysAgo(-(MAX_SYNC_DAYS - 1), new Date(from + "T00:00:00.000Z"));
  return { from, to: boundedTo < today ? boundedTo : today };
}

// Scheduled Workers have a bounded lifetime. A 30-minute lease cannot overlap
// a previous scheduled invocation; retain the failed row for the audit trail.
export async function expireAbandonedOrwiiRuns(db, now = new Date()) {
  const cutoff = new Date(now.getTime() - 30 * 60_000).toISOString();
  return db.prepare(`
    UPDATE fleet_orwii_fuel_sync_runs
    SET status = 'error', finished_at = ?, error_code = 'orwii_run_abandoned',
        error_message = 'Předchozí běh nedokončil zápis v časovém limitu. Období nebylo potvrzeno; následuje bezpečné opakování.'
    WHERE status = 'running' AND julianday(started_at) < julianday(?)
  `).bind(now.toISOString(), cutoff).run();
}

function isUniqueRunningSyncError(error) {
  const message = cleanString(error?.message);
  return message.includes("UNIQUE constraint failed") || message.includes("idx_fleet_orwii_fuel_single_running");
}

async function lastSuccessfulSync(db) {
  return db.prepare(`
    SELECT requested_to
    FROM fleet_orwii_fuel_sync_runs
    WHERE status = 'completed'
    ORDER BY finished_at DESC
    LIMIT 1
  `).first();
}

async function updateOrwiiRuleState(db, { finishedAt, status, message }) {
  await db.prepare(`
    UPDATE module_rules
    SET last_run_at = ?, last_run_status = ?, last_run_message = ?, updated_at = ?
    WHERE id = ?
  `).bind(finishedAt, status, message, finishedAt, SYNC_RULE_ID).run();
}

function transactionStatements(db, transaction) {
  const match = transaction.match || {};
  return db.prepare(`
    INSERT INTO fleet_orwii_fuel_transactions (
      external_id, occurred_at, fuel_type, liters, unit_price, total_price, odometer_km,
      license_plate, orwii_vehicle_id, fuel_chip_id, matched_vehicle_id, match_status,
      match_method, source_payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(external_id) DO UPDATE SET
      occurred_at = excluded.occurred_at,
      fuel_type = excluded.fuel_type,
      liters = excluded.liters,
      unit_price = excluded.unit_price,
      total_price = excluded.total_price,
      odometer_km = excluded.odometer_km,
      license_plate = excluded.license_plate,
      orwii_vehicle_id = excluded.orwii_vehicle_id,
      fuel_chip_id = excluded.fuel_chip_id,
      matched_vehicle_id = CASE WHEN fleet_orwii_fuel_transactions.match_method IN ('manual_confirmed','documented_temporal','fuel_identity_assignment') THEN fleet_orwii_fuel_transactions.matched_vehicle_id ELSE excluded.matched_vehicle_id END,
      match_status = CASE WHEN fleet_orwii_fuel_transactions.match_method IN ('manual_confirmed','documented_temporal','fuel_identity_assignment') THEN fleet_orwii_fuel_transactions.match_status ELSE excluded.match_status END,
      match_method = CASE WHEN fleet_orwii_fuel_transactions.match_method IN ('manual_confirmed','documented_temporal','fuel_identity_assignment') THEN fleet_orwii_fuel_transactions.match_method ELSE excluded.match_method END,
      source_payload_json = excluded.source_payload_json,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    transaction.externalId, transaction.timestamp || null, transaction.fuelType || null,
    transaction.liters, transaction.unitPrice, transaction.totalPrice, transaction.odometerKm,
    transaction.licensePlate || null, transaction.vehicleExternalId || null, transaction.chipId || null,
    match.vehicleId || null, match.status || "unmatched", match.method || null,
    JSON.stringify(transaction.raw || {})
  );
}

async function upsertTransactions(db, transactions) {
  for (let index = 0; index < transactions.length; index += 50) {
    await db.batch(transactions.slice(index, index + 50).map((transaction) => transactionStatements(db, transaction)));
  }
}

function storedTransaction(row = {}) {
  return {
    externalId: cleanString(row.external_id),
    timestamp: cleanString(row.occurred_at),
    fuelType: cleanString(row.fuel_type),
    liters: finiteNumber(row.liters),
    unitPrice: finiteNumber(row.unit_price),
    totalPrice: finiteNumber(row.total_price),
    odometerKm: finiteNumber(row.odometer_km),
    licensePlate: normalizeLicensePlate(row.license_plate),
    vehicleExternalId: cleanString(row.orwii_vehicle_id),
    chipId: cleanString(row.fuel_chip_id),
    ...normalizeOrwiiPerson({ driver: { id: row.orwii_person_id, name: row.orwii_person_name }, driverIdentifierValue: row.orwii_person_chip }),
    previousMatch: {
      vehicleId: cleanString(row.matched_vehicle_id),
      status: cleanString(row.match_status || "unmatched"),
      method: cleanString(row.match_method)
    },
    raw: {}
  };
}

async function loadStoredTransactions(db) {
  const result = await db.prepare(`
    SELECT external_id, occurred_at, fuel_type, liters, unit_price, total_price, odometer_km,
           license_plate, orwii_vehicle_id, fuel_chip_id, matched_vehicle_id, match_status, match_method,
           COALESCE(json_extract(source_payload_json,'$.driver.id'),json_extract(source_payload_json,'$.driverId'),json_extract(source_payload_json,'$.driver_id')) AS orwii_person_id,
           COALESCE(json_extract(source_payload_json,'$.driverIdentifierValue'),json_extract(source_payload_json,'$.driverChipId'),json_extract(source_payload_json,'$.driver_chip_id')) AS orwii_person_chip,
           COALESCE(json_extract(source_payload_json,'$.driver.name'),json_extract(source_payload_json,'$.driver.fullName'),json_extract(source_payload_json,'$.driverName'),json_extract(source_payload_json,'$.driver_name')) AS orwii_person_name
    FROM fleet_orwii_fuel_transactions
    ORDER BY occurred_at DESC, external_id
  `).all();
  return (result.results || []).map(storedTransaction);
}

function matchTransactions(transactions, vehicles) {
  return transactions.map((transaction) => ({
    ...transaction,
    match: ["manual_confirmed", "documented_temporal", "fuel_identity_assignment"].includes(transaction.previousMatch?.method)
      ? { ...transaction.previousMatch }
      : matchFuelTransactionToVehicle(transaction, vehicles)
  }));
}

function reconciliationStatement(db, transaction, updatedAt) {
  const match = transaction.match || {};
  return db.prepare(`
    UPDATE fleet_orwii_fuel_transactions
    SET matched_vehicle_id = ?, match_status = ?, match_method = ?, updated_at = ?
    WHERE external_id = ?
      AND COALESCE(match_method, '') NOT IN ('manual_confirmed','documented_temporal','fuel_identity_assignment')
      AND (
        COALESCE(matched_vehicle_id, '') <> ?
        OR COALESCE(match_status, '') <> ?
        OR COALESCE(match_method, '') <> ?
      )
  `).bind(
    match.vehicleId || null,
    match.status || "unmatched",
    match.method || null,
    updatedAt,
    transaction.externalId,
    match.vehicleId || "",
    match.status || "unmatched",
    match.method || ""
  );
}

function matchSummary(transactions = []) {
  return transactions.reduce((result, transaction) => {
    const status = cleanString(transaction?.match?.status || "unmatched");
    result[status] = (result[status] || 0) + 1;
    return result;
  }, { matched: 0, unmatched: 0, ambiguous: 0 });
}

export async function reconcileStoredOrwiiFuelTransactions(db, options = {}) {
  const updatedAt = cleanString(options.updatedAt) || new Date().toISOString();
  const stored = await loadStoredTransactions(db);
  let vehicles = await loadFleetVehiclesFromAliases(db);
  const firstPass = matchTransactions(stored, vehicles);
  await persistMatchedOrwiiAliases(db, firstPass, { updatedAt });
  vehicles = await loadFleetVehiclesFromAliases(db);
  const reconciled = matchTransactions(stored, vehicles);
  const statements = reconciled.map((transaction) => reconciliationStatement(db, transaction, updatedAt));
  const results = [];
  for (let index = 0; index < statements.length; index += 50) {
    results.push(...await db.batch(statements.slice(index, index + 50)));
  }
  await persistMatchedOrwiiAliases(db, reconciled, { updatedAt });
  const updated = results.reduce((total, result) => total + Number(result?.meta?.changes || 0), 0);
  return {
    total: reconciled.length,
    updated,
    vehicles: vehicles.length,
    summary: matchSummary(reconciled),
    transactions: reconciled
  };
}


function verificationRows(rows, stored = false) {
  return rows.map(row => ({
    id: cleanString(stored ? row.external_id : row.externalId),
    at: cleanString(stored ? row.occurred_at : row.timestamp),
    liters: finiteNumber(row.liters),
    unitPrice: finiteNumber(stored ? row.unit_price : row.unitPrice),
    totalPrice: finiteNumber(stored ? row.total_price : row.totalPrice)
  })).sort((a, b) => a.id.localeCompare(b.id));
}
async function verificationDigest(rows) {
  const cryptoApi = Reflect.get(globalThis, "crypto");
  const digest = await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(rows)));
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}
export async function verifyOrwiiFuelMirror(db, transactions, { from = "", to = "", proofId = "", phase = "sync" } = {}) {
  const nextDay = isoDateDaysAgo(-1, new Date(to + "T00:00:00Z"));
  const result = await db.prepare(`SELECT external_id, occurred_at, liters, unit_price, total_price
    FROM fleet_orwii_fuel_transactions WHERE occurred_at >= ? AND occurred_at < ? ORDER BY external_id`)
    .bind(from + "T00:00:00.000Z", nextDay + "T00:00:00.000Z").all();
  const expected = verificationRows(transactions), stored = verificationRows(result.results || [], true);
  const expectedById = new Map(expected.map(row => [row.id, row])), storedById = new Map(stored.map(row => [row.id, row]));
  const missing = expected.filter(row => !storedById.has(row.id)).map(row => row.id);
  const unexpected = stored.filter(row => !expectedById.has(row.id)).map(row => row.id);
  const changed = expected.filter(row => storedById.has(row.id) && JSON.stringify(row) !== JSON.stringify(storedById.get(row.id))).map(row => row.id);
  const matched = missing.length === 0 && unexpected.length === 0 && changed.length === 0 && expected.length === stored.length;
  const metadata = {
    version: 1, phase, from, to, matched, expectedCount: expected.length, storedCount: stored.length,
    expectedLiters: expected.reduce((sum, row) => sum + (row.liters ?? 0), 0),
    storedLiters: stored.reduce((sum, row) => sum + (row.liters ?? 0), 0),
    expectedSha256: await verificationDigest(expected), storedSha256: await verificationDigest(stored),
    missingCount: missing.length, unexpectedCount: unexpected.length, changedCount: changed.length,
    missingIdSample: missing.slice(0, 20), unexpectedIdSample: unexpected.slice(0, 20), changedIdSample: changed.slice(0, 20)
  };
  const id = matched && proofId ? proofId : randomId("orwii-verification");
  await db.prepare(`INSERT OR IGNORE INTO audit_events (
    id, event_type, module_key, severity, actor_type, actor_id, entity_type, entity_id, idempotency_key, detail, metadata_json, created_at
  ) VALUES (?, 'orwii_fuel_source_verification', 'fleet', ?, 'system', ?, 'orwii_fuel_window', ?, ?, ?, ?, ?)`)
    .bind(id, matched ? "info" : "error", SYNC_RUNNER_NAME, from + "/" + to, id,
      matched ? "ORWII ID, litry a cenové hodnoty odpovídají uloženým datům." : "Zdroj ORWII se liší od uložených dat; období nebylo potvrzeno.",
      JSON.stringify(metadata), new Date().toISOString()).run();
  if (!matched) throw new OrwiiFuelStoreError("Zdroj ORWII neodpovídá uloženým ID, litrům nebo cenám. Období nebylo potvrzeno.", 502, "orwii_source_mirror_mismatch");
  return metadata;
}
export async function verifyOrwiiFuelRecoveryHistory(env) {
  const from = dateValue(env.ORWII_VERIFY_FROM, "Začátek ověření");
  const to = dateValue(env.ORWII_VERIFY_TO, "Konec ověření");
  if (!from || !to) return { status: "skipped", reason: "historical_verification_not_configured" };
  if (from > to || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || to > isoDateDaysAgo(0)) throw new OrwiiFuelStoreError("Neplatné období kontrolního ověření.", 400, "orwii_verification_range_invalid");
  const db = database(env, true), deadline = Date.now() + 120_000;
  let verifiedWindows = 0, reusedWindows = 0;
  for (let start = Date.parse(from); start <= Date.parse(to); start += MAX_SYNC_DAYS * 86_400_000) {
    const windowFrom = new Date(start).toISOString().slice(0, 10);
    const windowTo = new Date(Math.min(Date.parse(to), start + (MAX_SYNC_DAYS - 1) * 86_400_000)).toISOString().slice(0, 10);
    const proofId = "orwii-history-proof:" + from + ":" + to + ":" + windowFrom;
    const previous = await db.prepare("SELECT id FROM audit_events WHERE id = ? LIMIT 1").bind(proofId).first();
    if (previous) { reusedWindows++; continue; }
    if (Date.now() >= deadline) return { status: "pending", from, to, verifiedWindows, reusedWindows, nextFrom: windowFrom };
    const rows = await fetchTransactions(env, { from: windowFrom, to: windowTo });
    const transactions = rows.map(normalizeOrwiiFuelTransaction);
    await verifyOrwiiFuelMirror(db, transactions, { from: windowFrom, to: windowTo, proofId, phase: "historical" });
    verifiedWindows++;
  }
  return { status: "completed", from, to, verifiedWindows, reusedWindows };
}

/**
 * Cloudflare Worker entry point. It only reads ORWII and upserts an auditable
 * D1 mirror; it never creates fuel transactions in an external system.
 */
export async function runOrwiiFuelSyncAutomation(env, options = {}) {
  const db = database(env, true);
  const now = new Date(Number(options.scheduledTime || Date.now()));
  const startedAt = new Date().toISOString();
  await expireAbandonedOrwiiRuns(db, new Date(startedAt));
  const previous = await lastSuccessfulSync(db);
  if (options.recoveryOnly && previous?.requested_to >= isoDateDaysAgo(0, now)) {
    return { mode: "cloud-scheduled-sync", status: "skipped", reason: "recovery_caught_up", runner: SYNC_RUNNER_NAME };
  }
  const { from, to } = orwiiFuelSyncRange(previous, now, env.ORWII_RECOVERY_FROM);
  const run = {
    id: randomId("orwii-fuel-sync-run"),
    startedAt,
    from,
    to,
    triggeredBy: cleanString(options.triggeredBy) || "cloudflare-cron"
  };

  try {
    await db.prepare(`
      INSERT INTO fleet_orwii_fuel_sync_runs (
        id, status, started_at, requested_from, requested_to, started_by_user_id, started_by_name
      ) VALUES (?, 'running', ?, ?, ?, ?, ?)
    `).bind(run.id, run.startedAt, run.from, run.to, "system", SYNC_RUNNER_NAME).run();
  } catch (error) {
    if (isUniqueRunningSyncError(error)) {
      return { mode: "cloud-scheduled-sync", status: "skipped", reason: "another_run_active", runner: SYNC_RUNNER_NAME, from, to };
    }
    throw error;
  }

  try {
    const [rows, fleetVehicles] = await Promise.all([
      fetchTransactions(env, { from, to }),
      loadFleetVehiclesFromAliases(db)
    ]);
    const transactions = rows.map((row, index) => {
      const transaction = normalizeOrwiiFuelTransaction(row, index);
      return { ...transaction, match: matchFuelTransactionToVehicle(transaction, fleetVehicles) };
    });
    await upsertTransactions(db, transactions);
    const reconciliation = await reconcileStoredOrwiiFuelTransactions(db);
    await verifyOrwiiFuelMirror(db, transactions, { from, to, proofId: run.id + ":source-proof" });
    const fetchedIds = new Set(transactions.map((transaction) => transaction.externalId));
    const fetchedTransactions = reconciliation.transactions.filter((transaction) => fetchedIds.has(transaction.externalId));
    const summary = matchSummary(fetchedTransactions);
    const finishedAt = new Date().toISOString();
    await db.prepare(`
      UPDATE fleet_orwii_fuel_sync_runs
      SET status = 'completed', finished_at = ?, transaction_count = ?, matched_count = ?,
          unmatched_count = ?, ambiguous_count = ?, reprocessed_count = ?,
          stored_transaction_count = ?, stored_matched_count = ?
      WHERE id = ?
    `).bind(
      finishedAt,
      transactions.length,
      summary.matched,
      summary.unmatched,
      summary.ambiguous,
      reconciliation.updated,
      reconciliation.total,
      reconciliation.summary.matched,
      run.id
    ).run();
    const ruleMessage = `ORWII načteno ${transactions.length}; v D1 spárováno ${reconciliation.summary.matched} z ${reconciliation.total}; změněno ${reconciliation.updated}.`;
    await updateOrwiiRuleState(db, { finishedAt, status: "completed", message: ruleMessage });
    return {
      mode: "cloud-scheduled-sync",
      status: "completed",
      runner: SYNC_RUNNER_NAME,
      runId: run.id,
      from,
      to,
      transactionCount: transactions.length,
      ...summary,
      reprocessedCount: reconciliation.updated,
      storedTransactionCount: reconciliation.total,
      storedMatchedCount: reconciliation.summary.matched,
      fleetVehicleCount: reconciliation.vehicles
    };
  } catch (error) {
    const finishedAt = new Date().toISOString();
    const code = cleanString(error?.code) || "orwii_sync_failed";
    const message = cleanString(error?.message) || "Cloudová synchronizace ORWII selhala.";
    await db.prepare(`
      UPDATE fleet_orwii_fuel_sync_runs
      SET status = 'error', finished_at = ?, error_code = ?, error_message = ?
      WHERE id = ?
    `).bind(finishedAt, code, message, run.id).run();
    await updateOrwiiRuleState(db, { finishedAt, status: "error", message: "Cloudová synchronizace nebo párování ORWII selhalo." });
    throw error;
  }
}
