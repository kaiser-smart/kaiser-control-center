import {
  getVistosById,
  getVistosPage,
  getVistosSchemaEntity,
  loginVistosExecute
} from "./vistos-execute-client.js";
import {
  buildLeadHubDataOnlySelection,
  dnsMailRouteStatus,
  isSyntacticallyValidEmail,
  normalizeContactEmail,
  vistosSchemaColumnMetadata
} from "./vistos-contacts-audit.js";
import { WRITER_BUDGET_MS, recoveryDue, writerContext, fencedWriterEnv, writeAttempt, releaseWriter,
  attemptSummary, LAST_ATTEMPT_KEY } from "./vistos-leadhub-writer.js";

import { classifyVistosLeadHubSyncHealth } from "./vistos-leadhub-sync-health.js";

const AUDIT_PREFIX = "protected-audits/vistos-contact-cleanup-v4";
const AUDIT_LATEST_KEY = `${AUDIT_PREFIX}/latest.json`;
const SYNC_PREFIX = "protected-sync/vistos-leadhub-profiles";
const SYNC_STATE_KEY = `${SYNC_PREFIX}/state.json`;
const SYNC_SNAPSHOT_KEY = `${SYNC_PREFIX}/contact-snapshot.json`;
const SYNC_DNS_KEY = `${SYNC_PREFIX}/dns-state.json`;
const WRITER_LOCK_KEY = `${SYNC_PREFIX}/writer-lock.json`;
const IMPORT_STATE_KEY = `${SYNC_PREFIX}/import-state.json`;
const LEADHUB_BASE_URL = "https://api.leadhub.co";
const CONTACT_PAGE_SIZE = 1000;
const PROFILE_BATCH_LIMIT = 10;
// Count is only a ceiling. Dispatch is bounded by wall-time, shared provider
// rate reservations, bounded independent identities and durable journals.
const IMPORT_BATCH_LIMIT = 6;
const PACING_VERSION = "endpoint-pacing-v1";
const PROFILE_DISPATCH_BUDGET_MS = 35000;
// Reserve the write/readback window within the same HTTP request. A slow
// source catch-up must commit its queue and yield BEFORE dispatching writes.
const PROFILE_PREPARATION_BUDGET_MS = 25000;
// LeadHub documents 10/s and 30/min for each profile/subscription read
// endpoint. Keep two requests per minute in reserve and allow the already
// serialized endpoint families to drain one full, resumable CSV block.
const CSV_READ_BLOCK_LIMIT = 28;
const CSV_READ_BLOCK_BUDGET_MS = 70000;
const RATE_STATE_KEY = `${SYNC_PREFIX}/api-rate-reservations.json`;
const OVERLAP_MS = 10 * 60 * 1000;
const TAG_NAME = "eSMART Vistos DATA_ONLY";
const BUSINESS_STATE_KEY = `${SYNC_PREFIX}/business-state.json`;
const BUSINESS_CURRENT_KEY = `${SYNC_PREFIX}/business-current.json`;
const BUSINESS_DEFINITIONS = [
  { entity: "Contract", prefix: "contract", company: "Directory_FK", contacts: ["DirectoryManager_FK", "Koncovkakontakt_FK"], status: "Status_FK", activeStatus: "74" },
  { entity: "QuoteIssued", prefix: "quote", company: "Customer_FK", contacts: ["CustomerManager_FK"] },
  { entity: "OrderReceived", prefix: "order", company: "Customer_FK", contacts: ["CustomerManager_FK"] }
];

function relationId(row, field) {
  const value = row?.[`${field}_RecordId`] ?? row?.[field];
  if (value == null || clean(value) === "") return null;
  if (!/^\d+$/.test(clean(value))) throw syncError("business_fk_unverified", "Vazba neobsahuje jednoznačné číselné ID.");
  return String(BigInt(clean(value)));
}

function compactBusinessRow(row, definition) {
  const fields = ["Id", definition.company, ...definition.contacts, ...(definition.status ? [definition.status] : [])];
  if (fields.some(field => !Object.hasOwn(row, field) && !Object.hasOwn(row, `${field}_RecordId`))) {
    throw syncError("business_fields_missing", "Dokumentová projekce nevrátila požadovaná vazební pole.");
  }
  const values = fields.map(field => relationId(row, field));
  if (!values[0]) throw syncError("business_document_id_missing", "Dokument nemá potvrzené ID.");
  return values;
}

async function hydrateBusinessRow(env, session, row, definition, columns) {
  const present = (value, field) => Object.hasOwn(value, field) || Object.hasOwn(value, `${field}_RecordId`);
  if (columns.every(field => present(row, field))) return compactBusinessRow(row, definition);
  // Production evidence proves Contract.DirectoryManager_FK is omitted by
  // GetPageParam but returned by GetByIdParam. Do not invent null relations.
  const detail = await getVistosById(env, session, definition.entity, row.Id, columns);
  const values = compactBusinessRow(detail.row, definition);
  for (let index = 0; index < columns.length; index++) {
    if (present(row, columns[index]) && relationId(row, columns[index]) !== values[index]) {
      throw syncError("business_detail_changed", "Detail dokumentu nesouhlasí se stránkou; vazby nejsou ověřené.");
    }
  }
  return values;
}

// A missing projected field is not an empty relation. Collect one bounded
// page/detail comparison, privately, without changing selection or the cursor.
async function diagnoseBusinessFields(env, storage, state, definition) {
  const columns = ["Id", definition.company, ...definition.contacts, ...(definition.status ? [definition.status] : [])];
  const present = (row, field) => Object.hasOwn(row, field) || Object.hasOwn(row, `${field}_RecordId`);
  const session = await loginVistosExecute(env);
  const page = await getVistosPage(env, session, definition.entity, columns, {}, 0, 25);
  const sample = page.rows.find(row => columns.some(field => !present(row, field)));
  const detail = sample && /^\d+$/.test(clean(sample.Id))
    ? await getVistosById(env, session, definition.entity, sample.Id, columns) : null;
  const checkedAt = new Date().toISOString();
  const evidenceKey = `${SYNC_PREFIX}/business/${state.id}/${definition.entity}-field-evidence.json`;
  await putJson(storage, evidenceKey, { checkedAt, columns, page, detail });
  return { checkedAt, evidenceKey, pageRows: page.rows.length, detailStatus: detail?.status ?? null,
    fields: columns.map(field => ({ field,
      pageMissing: page.rows.filter(row => !present(row, field)).length,
      detailPresent: detail ? present(detail.row, field) : null,
      detailExplicitNull: detail && present(detail.row, field)
        ? (Object.hasOwn(detail.row, `${field}_RecordId`) ? detail.row[`${field}_RecordId`] : detail.row[field]) === null : null
    })) };
}

function verifyBusinessPasses(first, second, definition) {
  const canonical = pass => {
    if (!Number.isInteger(pass.total) || pass.rows.length !== pass.total
      || new Set(pass.rows.map(row => row[0])).size !== pass.total) {
      throw syncError("business_page_coverage_unverified", "Dokumentové stránky neprokázaly úplnost unikátních ID.");
    }
    return [...pass.rows].sort((a, b) => a[0].localeCompare(b[0]));
  };
  const left = canonical(first), right = canonical(second);
  if (first.total !== second.total || JSON.stringify(left) !== JSON.stringify(right)) {
    throw syncError("business_passes_changed", "Dva úplné běhy se liší v ID nebo vazbách; cílení zůstává neověřené.");
  }
  const relevant = definition.status ? right.filter(row => row.at(-1) === definition.activeStatus) : right;
  return { status: "VERIFIED", documents: right.length, activeDocuments: definition.status ? relevant.length : null,
    directIds: [...new Set(relevant.flatMap(row => row.slice(2, 2 + definition.contacts.length)).filter(Boolean))],
    companyIds: [...new Set(relevant.map(row => row[1]).filter(Boolean))] };
}

// Separate short READ invocations. No invoice/service reads and no profile,
// subscription, document or checkpoint writes. The shared lock serializes
// publication of relation evidence with profile selection.
export async function refreshVistosBusinessRelations(env) {
  return withVistosLeadHubWriter(env, async (writer, scopedEnv) => {
    env = scopedEnv;
    const storage = bucket(env);
    let state = await getJson(storage, BUSINESS_STATE_KEY);
    if (state && state.cursorVersion !== 2) {
      state.cursors = { [BUSINESS_DEFINITIONS[state.entityIndex]?.entity]: { pass: state.pass, offset: state.offset } };
      state.cursorVersion = 2;
      if (state.results?.Contract?.code === "business_fields_missing") {
        delete state.results.Contract;
        state.completedAt = null;
      }
    }
    if (state && !state.completedAt) {
      for (const definition of BUSINESS_DEFINITIONS) {
        const result = state.results?.[definition.entity];
        if (result?.status === "VERIFIED" && Date.now() - Date.parse(result.verifiedAt) >= 3600000) {
          delete state.results[definition.entity];
          state.cursors[definition.entity] = { pass: 0, offset: 0 };
        }
      }
    }
    const needsEvidence = BUSINESS_DEFINITIONS.find(definition =>
      state?.results?.[definition.entity]?.code === "business_fields_missing"
      && !state.results[definition.entity].fieldEvidence);
    if (needsEvidence) {
      let fieldEvidence;
      try { fieldEvidence = await diagnoseBusinessFields(env, storage, state, needsEvidence); }
      catch (error) { fieldEvidence = { checkedAt: new Date().toISOString(), code: clean(error?.code) || "business_field_evidence_failed" }; }
      state.results[needsEvidence.entity].fieldEvidence = fieldEvidence;
      await putJson(storage, BUSINESS_STATE_KEY, state);
      return { mode: "business-read", status: "UNVERIFIED", entity: needsEvidence.entity, fieldEvidence, messagesSent: 0 };
    }
    if (state?.completedAt && Date.now() - Date.parse(state.completedAt) < 3600000) {
      return { mode: "business-read", status: "CURRENT", results: state.summary, messagesSent: 0 };
    }
    if (!state || state.completedAt) state = { id: crypto.randomUUID(), startedAt: new Date().toISOString(),
      entityIndex: 0, pass: 0, offset: 0, results: {}, blocks: 0, cursorVersion: 2, cursors: {} };
    if (state.results[BUSINESS_DEFINITIONS[state.entityIndex]?.entity] || !BUSINESS_DEFINITIONS[state.entityIndex]) {
      state.entityIndex = BUSINESS_DEFINITIONS.findIndex(item => !state.results[item.entity]);
    }
    if (state.entityIndex < 0) {
      state.completedAt = new Date().toISOString();
      await putJson(storage, BUSINESS_STATE_KEY, state);
      return { mode: "business-read", status: "CAPTURED", results: state.summary, messagesSent: 0 };
    }
    const definition = BUSINESS_DEFINITIONS[state.entityIndex];
    const startingIndex = state.entityIndex;
    const savedCursor = state.cursors[definition.entity];
    if (savedCursor) { state.pass = savedCursor.pass; state.offset = savedCursor.offset; }
    const prefix = `${SYNC_PREFIX}/business/${state.id}`;
    const columns = ["Id", definition.company, ...definition.contacts, ...(definition.status ? [definition.status] : [])];
    try {
      const session = await loginVistosExecute(env);
      if (state.offset === 0 && state.pass === 0) {
        const schema = await getVistosSchemaEntity(env, session, definition.entity);
        const metadata = vistosSchemaColumnMetadata(schema);
        await putJson(storage, `${prefix}/${definition.entity}-schema.json`, schema);
        if (columns.some(field => !metadata.some(column => column.field === field))) {
          throw syncError("business_schema_fields_missing", "Schéma nepotvrdilo požadovaná vazební pole.");
        }
      }
      const passKey = `${prefix}/${definition.entity}-${state.pass}.json`;
      const pass = state.offset === 0 ? { total: null, rows: [] } : await getJson(storage, passKey);
      if (!pass || pass.rows.length < state.offset) throw syncError("business_saved_page_missing", "Uložený rozsah dokumentů chybí.");
      const blockStarted = Date.now();
      for (let page = 0; page < 3; page++) {
        if (page && Date.now() - blockStarted > 15000) break;
        const pageSize = definition.entity === "Contract" ? 100 : 1000;
        const read = await getVistosPage(env, session, definition.entity, columns, {}, state.offset, pageSize);
        const total = read.filtered;
        if (!read.countEvidence?.filteredReported || !Number.isInteger(total) || total < 0 || (pass.total != null && pass.total !== total)) {
          throw syncError("business_total_changed", "Počet dokumentů není potvrzený nebo se změnil během stránkování.");
        }
        pass.total = total;
        if (!read.rows.length && state.offset < total) throw syncError("business_page_missing", "Chybí dokumentová stránka.");
        // A detail block is short and resumable even when its HTTP invocation
        // ends early. Persist rows before the cursor; retries trim to cursor.
        pass.rows = pass.rows.slice(0, state.offset);
        for (let index = 0; index < read.rows.length; index += 4) {
          // Bounded READ concurrency only. A chunk commits in original page
          // order after every detail agrees; rejected chunks advance no cursor.
          // Wait for all reads to settle before releasing the shared lock.
          const chunk = await Promise.allSettled(read.rows.slice(index, index + 4)
            .map(row => hydrateBusinessRow(env, session, row, definition, columns)));
          const failed = chunk.find(result => result.status === "rejected");
          if (failed) throw failed.reason;
          pass.rows.push(...chunk.map(result => result.value));
          state.offset += chunk.length;
          if (Date.now() - blockStarted > 15000) break;
        }
        if (state.offset >= total) break;
      }
      await putJson(storage, passKey, pass);
      state.blocks++;
      if (state.offset >= pass.total) {
        if (state.pass === 0) { state.pass = 1; state.offset = 0; }
        else {
          const first = await getJson(storage, `${prefix}/${definition.entity}-0.json`);
          state.results[definition.entity] = { ...verifyBusinessPasses(first, pass, definition), verifiedAt: new Date().toISOString() };
          state.entityIndex++; state.pass = 0; state.offset = 0;
        }
      }
    } catch (error) {
      state.results[definition.entity] = { status: "UNVERIFIED", code: clean(error?.code) || "business_read_failed" };
      state.entityIndex++; state.pass = 0; state.offset = 0;
    }
    state.cursors[definition.entity] = { pass: state.pass, offset: state.offset };
    const unfinished = BUSINESS_DEFINITIONS.map((_, offset) => (startingIndex + offset + 1) % BUSINESS_DEFINITIONS.length)
      .find(index => !state.results[BUSINESS_DEFINITIONS[index].entity]);
    if (unfinished === undefined) state.completedAt = new Date().toISOString();
    else {
      state.entityIndex = unfinished;
      state.pass = state.cursors[BUSINESS_DEFINITIONS[unfinished].entity]?.pass || 0;
      state.offset = state.cursors[BUSINESS_DEFINITIONS[unfinished].entity]?.offset || 0;
    }
    if (state.results[definition.entity]) {
      const previous = await getJson(storage, BUSINESS_CURRENT_KEY);
      // Starting the next entity/capture must not erase still-fresh evidence
      // for other entities and oscillate all their profile flags.
      await putJson(storage, BUSINESS_CURRENT_KEY, { id: state.id, startedAt: state.startedAt,
        completedAt: new Date().toISOString(), results: { ...previous?.results, ...state.results } });
    }
    state.summary = Object.fromEntries(Object.entries(state.results).map(([entity, result]) => [entity, {
      status: result.status, code: result.code, documents: result.documents, activeDocuments: result.activeDocuments,
      directContactIds: result.directIds?.length, companyIds: result.companyIds?.length
    }]));
    await putJson(storage, BUSINESS_STATE_KEY, state);
    return { mode: "business-read", status: state.completedAt ? "CAPTURED" : "READING", entity: definition.entity,
      pass: state.pass, offset: state.offset, blocks: state.blocks, results: state.summary, messagesSent: 0 };
  });
}

function businessFlagsFor(row, evidence, now = Date.now()) {
  const fresh = evidence?.completedAt && now - Date.parse(evidence.completedAt) < 4 * 3600000;
  const flags = {};
  for (const definition of BUSINESS_DEFINITIONS) {
    const result = fresh && evidence.results?.[definition.entity];
    let direct = "UNVERIFIED", company = "UNVERIFIED";
    if (result?.status === "VERIFIED" && (!result.verifiedAt || now - Date.parse(result.verifiedAt) < 4 * 3600000)) {
      const contains = (values, id) => values instanceof Set ? values.has(id) : values.includes(id);
      direct = contains(result.directIds, clean(row.Id)) ? "YES" : "NO";
      try {
        const companyId = relationId(row, "Parent_FK");
        if (companyId !== "0") company = contains(result.companyIds, companyId) ? "YES" : "NO";
      }
      catch { /* Caption without an ID is not a confirmed company relation. */ }
    }
    flags[`${definition.prefix}_direct`] = direct;
    flags[`${definition.prefix}_company`] = company;
  }
  return flags;
}

// A capture's freshness controls NEW decisions, not whether a previously
// read-back-confirmed tag may be erased. Keep the last confirmed flags only
// while the source row and owned identity are unchanged. If either changed,
// defer that existing profile's write until fresh relation evidence arrives.
function businessFlagsForProfile(row, evidence, tracked, normalizedEmail, now = Date.now()) {
  const flags = businessFlagsFor(row, evidence, now);
  const previous = tracked?.businessFlags;
  if (!tracked?.synced || !tracked.active || tracked.email !== normalizedEmail || !previous) {
    return { flags, deferred: false };
  }
  const expired = Object.keys(flags).filter(key => flags[key] === "UNVERIFIED"
    && (previous[key] === "YES" || previous[key] === "NO"));
  if (!expired.length) return { flags, deferred: false };
  if (!row || tracked.rowHash !== fingerprint(row)) return { flags, deferred: true };
  for (const key of expired) flags[key] = previous[key];
  return { flags, deferred: false };
}

function clean(value) {
  return String(value ?? "").trim();
}

function validDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function vistosDateTime(value) {
  const date = validDate(value);
  return date ? date.toISOString().replace(/\.\d{3}Z$/, "Z") : "";
}

function bucket(env) {
  if (!env?.R2_ARCHIVE) {
    const error = new Error("Chybí chráněné R2 úložiště pro Vistos → LeadHub sync.");
    error.status = 503;
    error.code = "vistos_leadhub_storage_missing";
    throw error;
  }
  return env.R2_ARCHIVE;
}

async function getJson(storage, key) {
  const started = Date.now();
  try {
  const object = await storage.get(key);
  if (!object) return null;
  if (typeof object.json === "function") return await object.json();
  return JSON.parse(await object.text());
  } finally { addTiming(storage.syncMetrics, "storageRead", Date.now() - started); }
}

async function putJson(storage, key, value) {
  const started = Date.now();
  try {
  await storage.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: { protected: "true", integration: "vistos-leadhub-profiles" }
  });
  } finally { addTiming(storage.syncMetrics, "storageWrite", Date.now() - started); }
}

function addTiming(metrics, name, milliseconds) {
  if (!metrics) return;
  const entry = metrics.calls[name] ||= { count: 0, milliseconds: 0 };
  entry.count++; entry.milliseconds += milliseconds;
  entry.maxMs = Math.max(entry.maxMs || 0, milliseconds);
}

async function measured(env, name, operation) {
  const started = Date.now();
  try { return await operation(); }
  finally { addTiming(env.syncMetrics, name, Date.now() - started); }
}

function serialExecutor() {
  let tail = Promise.resolve();
  return operation => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
}

async function readTogether(promises) {
  const results = await Promise.allSettled(promises);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  return results.map(result => result.value);
}

function apiFamily(path) {
  return path.startsWith("/profiles/email-address/") ? "profileRead"
    : path.startsWith("/subscriptions/") ? (path.endsWith("/suppressed") ? "suppressionRead" : "subscriptionsRead")
    : path.startsWith("/campaigns") ? "campaignRead"
    : path === "/profiles/tags" ? "tagWrite" : path === "/profiles" ? "profileWrite"
    : path === "/segments" ? "segmentsRead" : path === "/segments/query/profiles" ? "exportWrite"
    : path === "/jobs" ? "jobsRead" : /^\/jobs\/[^/]+(?:\/result)?$/.test(path) ? "jobRead" : "otherLeadHub";
}

// Verified https://api.leadhub.co/openapi.json, 2026-09-13. These are local
// smooth pacing intervals, NOT provider-prescribed sleeps. 2.1s stays below
// BOTH 10/s and 30/min; no burst credit is invented on a new invocation.
const API_SPACING_MS = Object.freeze({ profileRead: 2100, subscriptionsRead: 2100,
  suppressionRead: 2100, profileWrite: 2100, tagWrite: 2100,
  campaignRead: 1200, jobRead: 1200, jobsRead: 10200, segmentsRead: 60200, exportWrite: 60200 });

// The durable workspace writer lock already excludes overlapping invocations.
// Pace actual dispatch in memory, persist handoff once per drained batch, and
// wait a full endpoint interval on EVERY fresh instance (including restart).
// A crash cannot spend capacity immediately: uncertain writes retain the lock,
// and even without a final rate handoff the next writer waits from its own start.
function createApiLimiter(storage, reservations = {}, now = Date.now, sleep = delay) {
  const startedAt = now();
  const families = new Map();
  const campaignGate = serialExecutor();
  const blocked = new Map();
  const limiter = (family, env) => {
    const spacing = API_SPACING_MS[family];
    if (!spacing) throw syncError("leadhub_rate_policy_missing", "Endpoint nemá ověřený limit API.");
    if (!families.has(family)) {
      families.set(family, serialExecutor());
      // Restart never spends capacity immediately after an earlier writer.
      // The prior writer has already drained before this limiter exists.
      // Source/ledger reads count toward restart cooldown; do not restart the
      // clock on the FIRST USE of each endpoint several seconds into a batch.
      reservations[family] = Math.max(Number(reservations[family]) || 0, startedAt + spacing);
    }
    return families.get(family)(async () => {
      if (blocked.has(family)) throw blocked.get(family);
      if (reservations[family] > now()) await sleep(reservations[family] - now(), env, "apiRateWait");
      if (blocked.has(family)) throw blocked.get(family);
      reservations[family] = now() + spacing;
    });
  };
  limiter.persist = () => putJson(storage, RATE_STATE_KEY, reservations);
  limiter.pause = (family, error) => {
    reservations[family] = Math.max(reservations[family] || 0, now() + error.retryAfterSeconds * 1000);
    const cancelled = syncError("leadhub_rate_paused", "Další požadavky endpointu čekají na další běh.", 503);
    Object.assign(cancelled, { requestNotDispatched: true, endpointFamily: family, retryAfterSeconds: error.retryAfterSeconds });
    blocked.set(family, cancelled);
  };
  // The campaign endpoint permits only 1/s. Serialize through response arrival
  // as well as dispatch: variable upstream latency must not bunch arrivals.
  limiter.runCampaign = (operation, env) => campaignGate(async () => {
    try { return await operation(); }
    // Reserve cooldown for the NEXT dispatch, not the caller returning this
    // response. The normal limiter consumes it once, including after restart.
    finally { reservations.campaignRead = Math.max(reservations.campaignRead || 0, now() + API_SPACING_MS.campaignRead); }
  });
  return limiter;
}

function retryAfterSeconds(value, now = Date.now()) {
  const text = String(value ?? "").trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(1, Math.ceil(Number(text)));
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(1, Math.ceil((date - now) / 1000)) : 60;
}

// Small, persisted ramp under the SAME writer. API pacing remains independent
// of lane count: success without 429 is not evidence of extra API quota.
function profileConcurrency(state, now = Date.now()) {
  const control = state.throughputControl;
  if (control?.version !== PACING_VERSION) return 3; // measured previous baseline: 2
  if (now < (control.cooldownUntil || 0)) return Math.max(1, Math.min(4, control.concurrency || 1));
  return Math.max(1, Math.min(4, control.concurrency || 3));
}

function recordThroughputControl(state, concurrency, metrics, run, durationMs, error, now = Date.now()) {
  const previous = state.throughputControl?.version === PACING_VERSION ? state.throughputControl : {};
  const reads = metrics.calls.profileRead;
  // One slow GET is not evidence of sustained overload: production outliers
  // also occur at one lane and otherwise renew cooldown forever. Keep maxMs
  // as telemetry; back off on aggregate latency, the whole-run budget or errors.
  // Existing cooldowns and gradual recovery from confirmed readbacks survive.
  const slow = durationMs > 85000
    || (reads?.count > 0 && reads.milliseconds / reads.count > 6000);
  if (error || metrics.rateLimits || slow) {
    state.throughputControl = { version: PACING_VERSION, concurrency: Math.max(1, concurrency - 1),
      healthyRuns: 0, confirmedProfiles: 0, windowStartedAt: now,
      cooldownUntil: now + Math.max(600000, (error?.retryAfterSeconds || 0) * 1000),
      reason: error?.code || (metrics.rateLimits ? "rate_limit" : "latency_budget") };
    return;
  }
  const control = { ...previous, version: PACING_VERSION, concurrency,
    windowStartedAt: previous.windowStartedAt || now, healthyRuns: (previous.healthyRuns || 0) + 1,
    confirmedProfiles: (previous.confirmedProfiles || 0) + run.readbackConfirmed, reason: "measuring" };
  if (now >= (control.cooldownUntil || 0) && now - control.windowStartedAt >= 180000
    && control.healthyRuns >= 3 && control.confirmedProfiles >= 6 && concurrency < 4) {
    Object.assign(control, { concurrency: concurrency + 1, windowStartedAt: now,
      healthyRuns: 0, confirmedProfiles: 0, reason: "bounded_step_after_confirmed_readbacks" });
  }
  state.throughputControl = control;
}

async function processBoundedProfiles(items, options, operation) {
  const started = Date.now();
  const ids = new Set(), emails = new Set();
  for (const item of items) {
    const email = normalizeContactEmail(item.normalizedEmail);
    if (ids.has(item.contactId) || (email && emails.has(email))) throw syncError("batch_identity_collision", "Dávka obsahuje kolidující identity.");
    ids.add(item.contactId); if (email) emails.add(email);
  }
  let next = 0, failure;
  const lane = async () => {
    while (!failure && next < items.length) {
      if (next && Date.now() - started >= options.budgetMs) return;
      const item = items[next++];
      options.onDispatch?.(item);
      try { await operation(item); }
      catch (error) { failure ||= error; options.onFailure?.(error); }
    }
  };
  // All started work settles before releasing the common lock. No floating
  // Promise or cancellation of an accepted provider write.
  await Promise.all(Array.from({ length: options.concurrency }, lane));
  if (failure) throw failure;
}

function fingerprint(value) {
  const text = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function syncError(code, message, status = 409) {
  const error = new Error(message); error.code = code; error.status = status; return error;
}

function contactReadColumns(snapshot) {
  const available = new Set((snapshot.schemaMetadata || []).map(field => field.field));
  const required = ["Id", "Modified", "Email1", "FirstName", "LastName", "DoNotWorkCompany", "Parent_FK"];
  if (required.some(field => !available.has(field))) throw syncError("contact_columns_unverified", "Chybí potvrzené Contact sloupce pro integraci.");
  // FK decorators and lowercase client-side id are response fields, not schema columns.
  return [...new Set([...required, ...Object.keys(snapshot.rows?.[0] || {}).filter(field => available.has(field))])];
}

function importSummary(state) {
  return { mode: "prepare-import", status: state.status, phase: state.phase, importId: state.id,
    sourceRows: state.sourceRows || 0, pagesRead: state.nextPage || 0, expectedRows: state.expectedRows,
    counts: state.counts || null, manifestKey: state.manifestKey || null,
    checkpointChanged: false, profileWrites: 0, readyForImport: false, sendAllowed: false };
}

export function verifyCompleteContactCapture(pages, expectedRows) {
  if (!Number.isInteger(expectedRows) || expectedRows < 0 || !Array.isArray(pages)) throw syncError("contact_capture_incomplete", "Chybí přesný počet Contact řádků.");
  const rows = pages.flat();
  const ids = rows.map(row => clean(row?.Id));
  if (rows.length !== expectedRows || ids.some(id => !id) || new Set(ids).size !== expectedRows) {
    throw syncError("contact_capture_incomplete", "Stránkování Contact neprokázalo úplnou množinu jednoznačných ID.");
  }
  return rows;
}

// Preparation never calls a profile/tag/subscription write endpoint and never
// advances the production delta checkpoint. All pages and manifests are private.
export async function prepareVistosLeadHubHistoricalImport(env) {
  return withVistosLeadHubWriter(env, async (writer, scopedEnv) => {
    env = scopedEnv;
    const storage = bucket(env);
    let state = await getJson(storage, IMPORT_STATE_KEY);
    if (state?.phase === "MANIFEST_READY") return importSummary(state);
    if (!state) {
      const baseline = await getJson(storage, SYNC_SNAPSHOT_KEY);
      if (!baseline?.rows?.length || !Array.isArray(baseline.schemaMetadata)) throw syncError("historical_baseline_missing", "Chybí potvrzený zdrojový model.");
      const id = crypto.randomUUID();
      state = { id, prefix: `${SYNC_PREFIX}/imports/${id}`, status: "PREPARING", phase: "CAPTURE",
        startedAt: new Date().toISOString(), captureStartedAt: new Date().toISOString(), nextPage: 0,
        sourceRows: 0, expectedRows: null, columns: contactReadColumns(baseline), readyForImport: false, sendAllowed: false };
      await putJson(storage, `${state.prefix}/schema.json`, baseline.schemaMetadata);
      await putJson(storage, IMPORT_STATE_KEY, state);
    }
    if (state.phase === "CAPTURE") {
      const session = await loginVistosExecute(env);
      for (let count = 0; count < 5; count += 1) {
        const page = await getVistosPage(env, session, "Contact", state.columns, {}, state.nextPage * CONTACT_PAGE_SIZE, CONTACT_PAGE_SIZE);
        if (!Number.isInteger(page.total) || page.total <= 0) throw syncError("contact_total_unverified", "Vistos nepotvrdil celkový počet Contact.");
        if (state.expectedRows === null) state.expectedRows = page.total;
        if (page.total !== state.expectedRows) throw syncError("contact_capture_source_changed", "Celkový počet Contact se během snímku změnil; snímek nebude použit.");
        const expectedLength = Math.min(CONTACT_PAGE_SIZE, state.expectedRows - state.nextPage * CONTACT_PAGE_SIZE);
        if (page.rows.length !== expectedLength) throw syncError("contact_capture_page_incomplete", "Vistos vrátil neúplnou stránku Contact.");
        await putJson(storage, `${state.prefix}/pages/${state.nextPage}.json`, page.rows);
        state.nextPage += 1; state.sourceRows += page.rows.length;
        if (state.sourceRows === state.expectedRows) {
          state.captureFinishedAt = new Date().toISOString(); state.phase = "ASSEMBLE"; break;
        }
      }
      await putJson(storage, IMPORT_STATE_KEY, state);
      return importSummary(state);
    }
    if (state.phase === "ASSEMBLE") {
      const pages = [];
      for (let page = 0; page < state.nextPage; page += 1) {
        const rows = await getJson(storage, `${state.prefix}/pages/${page}.json`);
        if (!Array.isArray(rows)) throw syncError("contact_capture_page_missing", "Chybí chráněná stránka Contact.");
        pages.push(rows);
      }
      let rows = verifyCompleteContactCapture(pages, state.expectedRows);
      const catchup = await loadContactDelta(env, state.captureStartedAt, new Date().toISOString(), state.columns);
      const byId = new Map(rows.map(row => [clean(row.Id), row]));
      for (const row of catchup.rows) {
        if (!clean(row.Id)) throw syncError("contact_delta_identity_missing", "Změnový Contact řádek nemá ID.");
        byId.set(clean(row.Id), row);
      }
      rows = [...byId.values()];
      state.captureChangesRead = catchup.rows.length;
      state.captureChangesThrough = catchup.periodTo;
      state.sourceRows = rows.length;
      const schemaMetadata = await getJson(storage, `${state.prefix}/schema.json`);
      const dns = await getJson(storage, SYNC_DNS_KEY);
      if (!dns?.results) throw syncError("historical_dns_missing", "Chybí dokončená DNS mapa.");
      state.missingDomains = [...new Set(rows.map(row => normalizeContactEmail(row.Email1))
        .filter(isSyntacticallyValidEmail).map(email => email.split("@")[1]))].filter(domain => !dns.results[domain]);
      await putJson(storage, `${state.prefix}/snapshot.json`, { rows, schemaMetadata,
        captureStartedAt: state.captureStartedAt, captureFinishedAt: state.captureFinishedAt,
        sourceTotal: state.expectedRows, reconciledSourceRows: rows.length,
        changesThrough: state.captureChangesThrough, runId: state.id });
      await putJson(storage, `${state.prefix}/dns.json`, dns);
      state.phase = "DNS_NEW_DOMAINS";
      await putJson(storage, IMPORT_STATE_KEY, state);
      return importSummary(state);
    }
    if (state.phase === "DNS_NEW_DOMAINS") {
      const dns = await getJson(storage, `${state.prefix}/dns.json`);
      for (const domain of state.missingDomains.slice(0, 20)) {
        const result = await dnsMailRouteStatus(domain);
        dns.results[domain] = { status: result.status, checkedAt: new Date().toISOString() };
      }
      state.missingDomains = state.missingDomains.slice(20);
      dns.domains = Object.keys(dns.results).sort(); dns.nextDomainStart = dns.domains.length;
      await putJson(storage, `${state.prefix}/dns.json`, dns);
      if (!state.missingDomains.length) state.phase = "SELECTION";
      await putJson(storage, IMPORT_STATE_KEY, state);
      return importSummary(state);
    }
    if (state.phase === "SELECTION") {
      const snapshot = await getJson(storage, `${state.prefix}/snapshot.json`);
      const dns = await getJson(storage, `${state.prefix}/dns.json`);
      const selection = buildLeadHubDataOnlySelection(snapshot.rows, snapshot.schemaMetadata, { domainStatuses: dns.results });
      if (selection.status !== "COMPLETE") throw syncError("historical_selection_incomplete", "Nový výběr není úplný.");
      await putJson(storage, `${state.prefix}/selection.json`, selection);
      state.eligibleEmails = selection.dataOnlyUniqueEmails;
      await assertLeadHubWorkspace(env);
      // READ export job only; its query has no segment/audience restriction.
      const job = await leadHubRequest(env, "/segments/query/profiles", { method: "POST", body: { segments: [{ targetingBlocks: [] }] } });
      if (job.status !== 202 || !clean(job.payload?.job_id)) throw syncError("leadhub_export_not_accepted", "LeadHub nepotvrdil exportní úlohu.");
      state.exportJobId = job.payload.job_id; state.phase = "EXPORT_WAIT";
      await putJson(storage, IMPORT_STATE_KEY, state);
      return importSummary(state);
    }
    if (state.phase === "EXPORT_WAIT") {
      const job = await leadHubRequest(env, `/jobs/${encodeURIComponent(state.exportJobId)}`);
      if (job.payload?.job_id !== state.exportJobId || job.payload?.errors?.length) throw syncError("leadhub_export_failed", "Export profilů selhal nebo neodpovídá úloze.");
      if (!["waiting", "processing", "done"].includes(job.payload?.state)) throw syncError("leadhub_export_failed", "Export profilů nemá platný pokračovací stav.");
      if (job.payload?.state !== "done") return importSummary(state);
      await assertLeadHubWorkspace(env);
      const config = leadHubConfig(env);
      const response = await fetch(`${config.baseUrl}/jobs/${encodeURIComponent(state.exportJobId)}/result`, { headers: { Authorization: config.token } });
      if (!response.ok) throw syncError("leadhub_export_download_failed", "Výsledek exportu nelze stáhnout.");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes[0] !== 31 || bytes[1] !== 139) throw syncError("leadhub_export_format_unverified", "Export nemá potvrzený JSONL Gzip formát.");
      const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
      let profiles;
      try { profiles = text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
      catch { throw syncError("leadhub_export_parse_failed", "Export obsahuje nevalidní JSONL."); }
      const selection = await getJson(storage, `${state.prefix}/selection.json`);
      const manifest = buildLeadHubImportManifest(selection.dataOnly, profiles, {
        workspaceId: "8d8bf07372ad4244877308cbd94c8e78", sourceRunId: state.id,
        sourceCount: selection.dataOnly.length, exportCount: profiles.length, exportState: "done",
        exportJobId: state.exportJobId, allProfiles: true, snapshotCaptureStartedAt: state.captureStartedAt,
        snapshotCaptureFinishedAt: state.captureFinishedAt, exportCreatedAt: job.payload.created_date
      });
      if (manifest.status !== "PLANNED") throw syncError("historical_manifest_blocked", "Manifest neprošel kontrolou úplnosti a identit.");
      await putJson(storage, `${state.prefix}/leadhub-export.json`, profiles);
      state.manifestKey = `${state.prefix}/manifest.json`;
      await putJson(storage, state.manifestKey, manifest);
      state.exportProfiles = profiles.length; state.counts = manifest.counts; state.phase = "MANIFEST_READY";
      state.status = "PREPARED_NOT_IMPORTED"; state.preparedAt = new Date().toISOString();
      await putJson(storage, IMPORT_STATE_KEY, state);
      return importSummary(state);
    }
    throw syncError("historical_stage_unknown", "Neznámá fáze přípravy importu.");
  });
}

function modifiedDate(row) {
  return validDate(row?.Modified || row?.modified || row?.Updated || row?.updated);
}

function assertModifiedWindow(rows, from, to, phase = "delta") {
  // The actual Modified_From filter is transmitted at whole-second precision.
  // Validate that exact boundary without changing the saved checkpoint.
  const start = from == null ? null : validDate(from);
  const lower = start && validDate(vistosDateTime(start));
  const upper = to == null ? null : validDate(to);
  const invalidWindow = !lower || !upper || start > upper;
  const counts = { phase: phase === "control" ? "control" : "delta", invalidWindow,
    checked: rows.length, missing: 0, before: 0, after: 0 };
  if (!invalidWindow) {
    for (const row of rows) {
      const modified = modifiedDate(row);
      if (!modified) counts.missing++;
      else if (modified < lower) counts.before++;
      else if (modified.getTime() > upper.getTime() + 60 * 1000) counts.after++;
    }
  }
  if (invalidWindow || counts.missing || counts.before || counts.after) {
    const error = new Error("Vistos nepotvrdil Modified filtr pro Contact; checkpoint nebyl posunut.");
    error.status = 502;
    error.code = "vistos_contact_modified_filter_unreliable";
    error.modifiedWindow = counts;
    throw error;
  }
}

async function loadContactDelta(env, checkpoint, periodTo, columns) {
  const session = await loginVistosExecute(env);
  const from = new Date(validDate(checkpoint).getTime() - OVERLAP_MS);
  const to = validDate(periodTo) || new Date();
  const filter = { Modified_From: vistosDateTime(from), Modified_To: vistosDateTime(to) };
  const first = await getVistosPage(env, session, "Contact", columns, filter, 0, CONTACT_PAGE_SIZE);
  const expected = first.filtered;
  if (!Number.isInteger(expected) || expected < 0) throw syncError("vistos_delta_total_unverified", "Vistos nepotvrdil počet změnových řádků.");
  const pages = Math.max(1, Math.ceil(expected / CONTACT_PAGE_SIZE));
  const rows = [...first.rows];
  for (let page = 1; page < pages; page += 1) {
    const result = await getVistosPage(env, session, "Contact", columns, filter, page * CONTACT_PAGE_SIZE, CONTACT_PAGE_SIZE);
    rows.push(...result.rows);
  }
  assertModifiedWindow(rows, from, to);
  if (rows.length !== expected || rows.some(row => !clean(row.Id)) || new Set(rows.map(row => clean(row.Id))).size !== rows.length) {
    throw syncError("vistos_delta_incomplete", "Změnové stránky neprokázaly úplnost jednoznačných Contact ID.");
  }
  return { rows, pages, filter, periodFrom: from.toISOString(), periodTo: to.toISOString(), session };
}

async function verifyModifiedPositiveControl(env, snapshot) {
  const known = snapshot.rows.find(row => clean(row.Id) && validDate(row.Modified));
  if (!known) throw syncError("vistos_modified_positive_control_missing", "Chybí známý Contact pro pozitivní kontrolu změnového filtru.");
  const timestamp = validDate(known.Modified).getTime();
  const from = new Date(timestamp - 1000), to = new Date(timestamp + 1000);
  const session = await loginVistosExecute(env);
  const page = await getVistosPage(env, session, "Contact", ["Id", "Modified"], {
    Modified_From: vistosDateTime(from), Modified_To: vistosDateTime(to)
  }, 0, CONTACT_PAGE_SIZE);
  if (!page.rows.length || !Number.isInteger(page.filtered) || page.filtered < 1) {
    throw syncError("vistos_modified_positive_control_failed", "Změnový filtr nevrátil řádky pro známý existující čas změny.");
  }
  assertModifiedWindow(page.rows, from, to, "control");
  if (!page.rows.some(row => clean(row.Id) === clean(known.Id))) {
    throw syncError("vistos_modified_positive_identity_unverified", "Pozitivní kontrola filtru nepotvrdila známé Contact ID.");
  }
  return { status: "PASS", testedAt: new Date().toISOString(), knownIdFound: true, rowsRead: page.rows.length, filtered: page.filtered };
}

function leadHubConfig(env) {
  const token = clean(env?.LEADHUB_API_TOKEN);
  if (!token) {
    const error = new Error("Chybí secret LEADHUB_API_TOKEN.");
    error.status = 503;
    error.code = "leadhub_api_token_missing";
    throw error;
  }
  return { token, baseUrl: clean(env?.LEADHUB_API_BASE_URL) || LEADHUB_BASE_URL };
}

async function leadHubRequest(env, path, options = {}) {
  const family = apiFamily(path);
  if (path.startsWith("/subscriptions/") && options.method && options.method !== "GET") {
    throw syncError("subscription_write_forbidden", "Import nesmí měnit odběry.");
  }
  if (family === "campaignRead" && env.syncApiLimiter?.runCampaign && !env.syncCampaignGated) {
    return env.syncApiLimiter.runCampaign(() => leadHubRequest({ ...env, syncCampaignGated: true }, path, options), env);
  }
  if (env.syncApiLimiter) await env.syncApiLimiter(family, env);
  env.syncWriter?.checkDeadline();
  if (options.method && options.method !== "GET") await env.syncWriter?.assertActive();
  if (env.syncWriter?.halted && options.method && options.method !== "GET") {
    const error = syncError("coordinator_halted", "Zapisovatel zastavil zahajování dalších zápisů.");
    error.requestNotDispatched = true;
    throw error;
  }
  const startedAt = Date.now();
  const config = leadHubConfig(env);
  const response = await fetch(`${config.baseUrl}${path}`, {
    signal: AbortSignal.timeout(Math.max(1, Math.min(20000, (env.syncRequestDeadline || Infinity) - Date.now()))),
    method: options.method || "GET",
    headers: {
      Accept: "application/json",
      Authorization: config.token,
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" })
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
  });
  const payload = await response.json().catch(() => null);
  // Only operation families and timings, never email paths, bodies or secrets.
  addTiming(env.syncMetrics, family, Date.now() - startedAt);
  if (env.syncMetrics && response.status === 429) env.syncMetrics.rateLimits++;
  if (!response.ok && !(options.allow404 && response.status === 404)) {
    const error = new Error(`LeadHub API request selhal (${response.status}).`);
    error.status = 502;
    error.code = "leadhub_api_request_failed";
    error.upstreamStatus = response.status;
    error.endpointFamily = family;
    // Only the initial GET can establish a no-write rejection. Never mark
    // post-write readback, safety reads or mutations as safe to skip.
    error.preWriteProfileReadRejected = options.profilePreflight === true
      && (!options.method || options.method === "GET") && family === "profileRead" && response.status === 422;
    error.retryAfterSeconds = response.status === 429 ? retryAfterSeconds(response.headers.get("retry-after")) : 0;
    if (response.status === 429) {
      env.syncApiLimiter?.pause?.(family, error);
      if (env.syncWriter) env.syncWriter.halted = true;
    }
    throw error;
  }
  return { status: response.status, payload, durationMs: Date.now() - startedAt };
}

async function assertLeadHubWorkspace(env) {
  const read = await leadHubRequest(env, "/segments");
  if (!Array.isArray(read.payload) || !read.payload.some(segment => segment.id === "b17444f7663241a0adb31b9a47dcf1a0")) {
    throw syncError("leadhub_workspace_unverified", "Klíč nepotvrdil známé publikum workspace kaiserservis.cz.");
  }
  return { httpStatus: read.status, workspaceAnchorFound: true };
}

async function delay(milliseconds, env, reason = "fixedWait") {
  const started = Date.now();
  if (env?.syncRequestDeadline && started + milliseconds >= env.syncRequestDeadline) {
    throw syncError("writer_deadline_exceeded", "Vypršel čas běhu synchronizace.");
  }
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
  env?.syncWriter?.checkDeadline();
  addTiming(env?.syncMetrics, reason, Date.now() - started);
}

async function readbackProfile(env, email, predicate) {
  const path = `/profiles/email-address/${encodeURIComponent(email)}`;
  let last = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    last = await leadHubRequest(env, path, { allow404: true });
    if (last.status === 200 && predicate(last.payload)) return last.payload;
    // This observation wait already overlaps the limiter's absolute permit.
    // Keep it outside its serial gate so other ready identities are not held.
    if (attempt < 7) await delay(Math.min(1500 * (attempt + 1), 3000), env, "readbackPollWait");
  }
  return null;
}

function profileUserId(contactId) {
  const id = clean(contactId);
  if (!id || `vistos-contact-${id}`.length > 50) {
    const error = new Error("Identifikátor kontaktu nelze bezpečně použít v LeadHubu.");
    error.code = "leadhub_invalid_source_identity";
    error.status = 409;
    throw error;
  }
  return `vistos-contact-${id}`;
}

async function acceptedProfileWrite(env, path, options, safety, record, stage) {
  let accepted;
  try { accepted = await leadHubRequest(env, path, options); }
  catch (error) {
    // 429 explicitly rejected this request. Preserve an earlier accepted
    // stage, if any; never retry an ambiguous timeout/5xx as a fresh write.
    if (error.upstreamStatus === 429 || error.requestNotDispatched === true) {
      await record(safety, { rejected: true, httpStatus: error.upstreamStatus || null, notDispatched: error.requestNotDispatched === true });
    }
    throw error;
  }
  // Public OpenAPI promises 202 but no job_id for these write endpoints.
  // Acceptance is journalled, never confused with the subsequent GET readback.
  if (accepted.status !== 202) throw syncError("leadhub_write_acceptance_unverified", "LeadHub nepotvrdil přijetí zápisu.");
  await record(safety, { stage, httpStatus: accepted.status, providerDurationMs: accepted.durationMs });
}

// Uses the deployed secrets and READ operations only. A missing profile is not
// treated as proof of an empty subscription/suppression state.
export async function verifyVistosLeadHubReadAccess(env) {
  const result = { mode: "read-preflight", checkedAt: new Date().toISOString(), checks: {}, writes: 0, messagesSent: 0 };
  const check = async (name, operation) => {
    const start = Date.now();
    try { result.checks[name] = { status: "PASS", ...await operation() }; }
    catch (error) {
      result.checks[name] = { status: "FAIL", code: clean(error?.code) || "read_preflight_failed", upstreamStatus: Number(error?.upstreamStatus) || 0 };
    }
    result.checks[name].durationMs = Date.now() - start;
  };
  await check("checkpoint", async () => {
    const state = await getJson(bucket(env), SYNC_STATE_KEY);
    if (!state?.checkpoint) throw new Error("missing checkpoint");
    return { checkpoint: state.checkpoint, pending: state.pending?.length || 0, trackedProfiles: Object.keys(state.profiles || {}).length };
  });
  await check("vistosConfiguration", async () => {
    // Compare configuration without exposing any secret-store value.
    const configured = new URL(clean(env.VISTOS_API_BASE_URL));
    const matches = configured.origin.toLowerCase() === "https://kaiserservis.myvistos.com"
      && ["", "/", "/api/vistosapi"].includes(configured.pathname.toLowerCase().replace(/\/$/, ""));
    return { status: matches ? "PASS" : "FAIL", documentedEndpointMatches: matches };
  });
  await check("vistosOriginReachable", async () => {
    try {
      const response = await fetch("https://KaiserServis.myvistos.com/", { method: "HEAD", signal: AbortSignal.timeout(10000), redirect: "manual" });
      return { status: response.ok ? "PASS" : "FAIL", httpStatus: response.status };
    } catch (error) {
      return { status: "FAIL", code: "vistos_origin_unavailable", timeout: ["TimeoutError", "AbortError"].includes(error?.name) };
    }
  });
  let session;
  if (result.checks.vistosConfiguration.status === "PASS") await check("vistosLogin", async () => {
    session = await loginVistosExecute(env);
    return {};
  });
  if (session) await check("vistosContactRead", async () => {
    const page = await getVistosPage(env, session, "Contact", ["Id", "Modified"], {}, 0, 1);
    return { rows: page.rows.length, total: page.total };
  });
  await check("leadHubSegmentsRead", async () => {
    const read = await leadHubRequest(env, "/segments");
    const workspaceAnchorFound = Array.isArray(read.payload)
      && read.payload.some(segment => segment.id === "b17444f7663241a0adb31b9a47dcf1a0");
    return { status: workspaceAnchorFound ? "PASS" : "FAIL", httpStatus: read.status, workspaceAnchorFound };
  });
  await check("leadHubJobsRead", async () => {
    const read = await leadHubRequest(env, "/jobs");
    return { httpStatus: read.status };
  });
  await check("leadHubCampaignSafety", async () => await readCampaignSafety(env));
  // Reserved non-routable address; no profile, subscription or message is created.
  const absentEmail = `read-preflight-${crypto.randomUUID()}@example.invalid`;
  await check("leadHubAbsentProfileRead", async () => {
    const read = await leadHubRequest(env, `/profiles/email-address/${encodeURIComponent(absentEmail)}`, { allow404: true });
    return { httpStatus: read.status };
  });
  await check("leadHubAbsentSafetyRead", async () => {
    const encoded = encodeURIComponent(absentEmail);
    const subscriptions = await leadHubRequest(env, `/subscriptions/email-address/${encoded}`, { allow404: true });
    const suppression = await leadHubRequest(env, `/subscriptions/email-address/${encoded}/suppressed`, { allow404: true });
    const statuses = { subscriptionsHttpStatus: subscriptions.status, suppressionHttpStatus: suppression.status };
    try { parseSubscriptionSafety(subscriptions, suppression); return statuses; }
    catch (error) { return { ...statuses, status: "FAIL", code: error.code }; }
  });
  result.status = Object.values(result.checks).every(check => check.status === "PASS") ? "READ_ACCESS_VERIFIED" : "BLOCKED";
  result.readyForImport = false;
  result.sendAllowed = false;
  return result;
}

// A plan over completed protected exports, never an authorization to write.
// The executor must revalidate identities, source versions, automation triggers
// and subscription/suppression state under the shared writer before each write.
export function buildLeadHubImportManifest(items, profiles, evidence = {}) {
  const blocked = (reason) => ({ status: "BLOCKED", reason, items: [], readyForImport: false, sendAllowed: false });
  if (!Array.isArray(items) || !Array.isArray(profiles)
    || evidence.workspaceId !== "8d8bf07372ad4244877308cbd94c8e78"
    || !clean(evidence.sourceRunId) || evidence.sourceCount !== items.length
    || evidence.exportState !== "done" || !clean(evidence.exportJobId)
    || evidence.exportCount !== profiles.length || evidence.allProfiles !== true) {
    return blocked("INCOMPLETE_SOURCE_OR_PROFILE_EXPORT");
  }
  // Null credentials are legitimate anonymous visitors; malformed credentials
  // must not silently disappear from the collision index.
  if (profiles.some((p) => !p || typeof p !== "object" || Array.isArray(p)
    || !("credentials" in p)
    || (p.credentials !== null && (typeof p.credentials !== "object" || Array.isArray(p.credentials)
      || ["user_id", "email_address"].some((key) => !(key in p.credentials)
        || (p.credentials[key] !== null && typeof p.credentials[key] !== "string")))))) {
    return blocked("MALFORMED_PROFILE_EXPORT");
  }
  const index = (rows, keyOf) => {
    const result = new Map();
    rows.forEach((row, position) => {
      const key = keyOf(row);
      if (key) result.set(key, [...(result.get(key) || []), position]);
    });
    return result;
  };
  const sourceIds = index(items, (p) => clean(p?.contactId));
  const sourceEmails = index(items, (p) => normalizeContactEmail(p?.normalizedEmail));
  const targetIds = index(profiles, (p) => clean(p.credentials?.user_id));
  const targetEmails = index(profiles, (p) => normalizeContactEmail(p.credentials?.email_address));
  const manifest = items.map((item) => {
    const contactId = clean(item?.contactId);
    const normalizedEmail = normalizeContactEmail(item?.normalizedEmail);
    const userId = `vistos-contact-${contactId}`;
    const entry = { contactId, normalizedEmail, userId, action: "SKIP", reason: "", requiresPreflight: true };
    const skip = (reason) => ({ ...entry, reason });
    if (!contactId || !isSyntacticallyValidEmail(normalizedEmail) || userId.length > 50) return skip("INVALID_SOURCE_IDENTITY");
    if ((sourceIds.get(contactId) || []).length !== 1) return skip("DUPLICATE_SOURCE_CONTACT_ID");
    if ((sourceEmails.get(normalizedEmail) || []).length !== 1) return skip("DUPLICATE_SOURCE_EMAIL");
    const byEmail = targetEmails.get(normalizedEmail) || [];
    const byId = targetIds.get(userId) || [];
    if (byEmail.length > 1 || byId.length > 1) return skip("DUPLICATE_TARGET_IDENTITY");
    if (!byEmail.length && !byId.length) return { ...entry, action: "CREATE", reason: "NO_MATCH_IN_COMPLETE_EXPORT" };
    if (!byEmail.length) return skip("EMAIL_CHANGE_REQUIRES_IDENTITY_RESOLUTION");
    if (!byId.length) {
      const candidate = profiles[byEmail[0]];
      if (candidate.credentials.user_id !== null) return skip("FOREIGN_USER_ID_PRESERVED");
      const normalizeName = value => clean(value).normalize("NFC").toLocaleLowerCase("cs");
      if (!clean(item.firstName) || !clean(item.lastName)
        || normalizeName(item.firstName) !== normalizeName(candidate.credentials.first_name)
        || normalizeName(item.lastName) !== normalizeName(candidate.credentials.last_name)) {
        return skip("UNOWNED_PROFILE_NAME_EVIDENCE_INSUFFICIENT");
      }
      // Official Profile schema permits an explicit null tag collection.
      // Omitted/malformed collections are still unknown, not empty.
      if (candidate.tags !== null && !Array.isArray(candidate.tags)) return skip("TARGET_TAGS_UNKNOWN");
      const tags = (candidate.tags || []).filter(tag => tag?.name === TAG_NAME);
      if (tags.length > 1 || (tags.length && clean(tags[0].data?.vistos_contact_id) !== contactId)) {
        return skip("INTEGRATION_TAG_IDENTITY_CONFLICT");
      }
      // Link only through the owned tag and protected ledger. NEVER PUT a
      // user_id onto an existing unowned profile (the API may merge identities).
      return { ...entry, action: "UPDATE", reason: "UNIQUE_EMAIL_AND_FULL_NAME_TAG_ONLY_LINK",
        identityBinding: { mode: "EXISTING_EMAIL_TAG_ONLY", credentials: candidate.credentials,
          exportJobId: evidence.exportJobId } };
    }
    if (byEmail[0] !== byId[0]) return skip("EMAIL_AND_USER_ID_MATCH_DIFFERENT_PROFILES");
    const profile = profiles[byId[0]];
    const credentials = profile.credentials;
    if (credentials.user_id !== userId) return skip("NON_CANONICAL_TARGET_USER_ID");
    if (!Array.isArray(profile.tags)) return skip("TARGET_TAGS_UNKNOWN");
    const ownedTags = profile.tags.filter((tag) => tag?.name === TAG_NAME);
    if (ownedTags.length > 1) return skip("DUPLICATE_INTEGRATION_TAG");
    const tag = ownedTags[0];
    if (tag && clean(tag.data?.vistos_contact_id) !== contactId) return skip("INTEGRATION_TAG_IDENTITY_CONFLICT");
    // Missing source names do not authorize clearing an existing target name.
    const firstName = clean(item.firstName), lastName = clean(item.lastName);
    const namesEqual = (!firstName || firstName === clean(credentials.first_name))
      && (!lastName || lastName === clean(credentials.last_name));
    const tagEqual = tagDataMatches(tag?.data, { source: "Vistos Contact", data_only: 1, targeting_enabled: 1,
      newsletter_permission: "UNKNOWN", communication_status: clean(item.communicationStatus) || "UNKNOWN" });
    return { ...entry, action: namesEqual && tagEqual ? "NO_CHANGE" : "UPDATE", reason: "EMAIL_AND_OWNED_USER_ID_MATCH" };
  });
  const counts = { CREATE: 0, UPDATE: 0, NO_CHANGE: 0, SKIP: 0 };
  manifest.forEach((item) => { counts[item.action] += 1; });
  return { status: "PLANNED", evidence: { ...evidence }, counts, items: manifest, readyForImport: false, sendAllowed: false };
}

function tagDataMatches(actual, expected) {
  // Production GET evidence: LeadHub stores these sent numeric flags as
  // strings. Accept exactly 0/1 or "0"/"1", not blanks, truthiness or "01".
  const numericFlags = new Set(["data_only", "targeting_enabled", "suppression_checked"]);
  return Object.entries(expected).every(([key, value]) => actual?.[key] === value
    || (numericFlags.has(key) && (value === 0 || value === 1) && actual?.[key] === String(value)));
}

function tagPayload(item, active, reason, checked) {
  return {
    profile_identification: item.identityBinding?.mode === "EXISTING_EMAIL_TAG_ONLY"
      ? { email_address: item.normalizedEmail } : { user_id: profileUserId(item.contactId) },
    tag: {
      name: TAG_NAME,
      data: {
        source: "Vistos Contact",
        vistos_contact_id: clean(item.contactId),
        data_only: active ? 1 : 0,
        targeting_enabled: active ? 1 : 0,
        communication_status: clean(item.communicationStatus) || "UNKNOWN",
        newsletter_permission: "UNKNOWN",
        ...(item.businessFlags ? Object.fromEntries(Object.entries(item.businessFlags).map(([key, value]) => [key, active ? value : "NO"])) : {}),
        suppression_checked: checked.suppressed ? 1 : 0,
        exclusion_reason: clean(reason) || "NONE"
      }
    }
  };
}

function profileIdentityMatches(payload, item) {
  const credentials = payload?.credentials;
  if (normalizeContactEmail(credentials?.email_address) !== item.normalizedEmail) return false;
  if (item.identityBinding?.mode !== "EXISTING_EMAIL_TAG_ONLY") return credentials?.user_id === profileUserId(item.contactId);
  const expected = item.identityBinding.credentials;
  return expected?.user_id === null && credentials?.user_id === null
    && Object.keys(expected).every(key => JSON.stringify(credentials[key]) === JSON.stringify(expected[key]));
}

async function subscriptionRead(env, email) {
  const encoded = encodeURIComponent(email);
  const [subscriptions, suppressed] = await readTogether([
    leadHubRequest(env, `/subscriptions/email-address/${encoded}`, { allow404: true }),
    leadHubRequest(env, `/subscriptions/email-address/${encoded}/suppressed`, { allow404: true })
  ]);
  return parseSubscriptionSafety(subscriptions, suppressed);
}

function parseSubscriptionSafety(subscriptions, suppressed) {
  const states = subscriptions.payload?.subscriptions;
  if (subscriptions.status !== 200 || suppressed.status !== 200
    || !Array.isArray(states) || typeof suppressed.payload?.is_suppressed !== "boolean"
    || states.some((row) => !clean(row?.code) || !["subscribed", "unsubscribed"].includes(row?.state))
    || new Set(states.map(row => clean(row.code))).size !== states.length) {
    const error = new Error("LeadHub nepotvrdil úplný stav odběrů a blokací; zápis není bezpečný.");
    error.status = 502;
    error.code = "leadhub_safety_read_unverified";
    throw error;
  }
  return {
    subscriptions: states.map((row) => ({ code: clean(row.code), state: row.state })).sort((a, b) => a.code.localeCompare(b.code)),
    suppressed: suppressed.payload?.is_suppressed === true
  };
}

function assertSafetyUnchanged(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    const error = new Error("Po zápisu se změnily odběry nebo blokace. Další zápisy jsou zastavené.");
    error.status = 409;
    error.code = "leadhub_subscription_or_suppression_changed";
    throw error;
  }
}

async function readCampaignSafety(env) {
  const inertStates = new Set(["draft", "archived", "paused", "sent", "finished", "canceled", "terminated", "deleted"]);
  const types = new Set(["targeted-emailing", "targeted-emailing-ab", "incremental-emailing", "targeted-sms", "incremental-sms", "popup"]);
  let rows = 0;
  for (let page = 0; page < 20; page += 1) {
    if (page && !env.syncApiLimiter) await delay(1100, env, "campaignRateWait"); // Official campaign read limit: 1 request/second.
    const read = await leadHubRequest(env, `/campaigns?page=${page}`);
    if (!Array.isArray(read.payload)) {
      const error = new Error("Neověřený formát seznamu kampaní; zápis zastaven.");
      error.code = "leadhub_campaign_safety_unverified"; error.status = 409; throw error;
    }
    for (const campaign of read.payload) {
      if (!types.has(campaign.campaign_type) || (campaign.campaign_type !== "popup" && !inertStates.has(campaign.state))) {
        const error = new Error("Aktivní, naplánovaná nebo neověřená zprávová kampaň blokuje zápis profilů.");
        error.code = "leadhub_message_campaign_blocks_write"; error.status = 409; throw error;
      }
    }
    rows += read.payload.length;
    if (read.payload.length < 20) return { rows, pages: page + 1, activeMessageCampaigns: 0 };
  }
  const error = new Error("Seznam kampaní není úplný; zápis zastaven.");
  error.code = "leadhub_campaign_safety_incomplete"; error.status = 409; throw error;
}

function canIsolateProfileReadRejection(error, item, wasSynced, writeStarted) {
  return error?.preWriteProfileReadRejected === true && error.code === "leadhub_api_request_failed"
    && error.endpointFamily === "profileRead" && error.upstreamStatus === 422
    && item.desired === "active" && !wasSynced && !item.profileAlreadyCreated && !writeStarted;
}

function applyProfileReadRejections(pendingById, state) {
  for (const [id, item] of pendingById) {
    const rejected = state.profileReadRejections?.[id];
    if (rejected?.email === item.normalizedEmail && rejected.rowHash === item.rowHash
      && item.desired === "active" && !state.profiles?.[id]?.synced && !item.profileAlreadyCreated) {
      pendingById.delete(id);
    }
  }
}

async function upsertActiveProfile(env, item, beforeWrite = async () => {}) {
  if ([item.firstName, item.lastName].some(value => [...clean(value)].length > 50)) {
    throw syncError("leadhub_profile_attributes_invalid", "Jméno přesahuje doložený limit API; nebude zkráceno odhadem.");
  }
  const email = item.normalizedEmail;
  const encoded = encodeURIComponent(email);
  const [before, safety] = await readTogether([
    leadHubRequest(env, `/profiles/email-address/${encoded}`, { allow404: true, profilePreflight: true }),
    subscriptionRead(env, email)
  ]);
  const linked = item.identityBinding?.mode === "EXISTING_EMAIL_TAG_ONLY";
  if ((linked && before.status !== 200) || (before.status === 200 && !profileIdentityMatches(before.payload, item))) {
    const error = new Error("Profil stejného e-mailu nemá potvrzenou integrační identitu.");
    error.code = "leadhub_profile_identity_conflict";
    error.status = 409;
    throw error;
  }
  if (before.status === 200) {
    const tags = before.payload.tags;
    const owned = (Array.isArray(tags) ? tags : []).filter(tag => tag?.name === TAG_NAME);
    if ((tags !== null && !Array.isArray(tags)) || owned.length > 1
      || owned.some(tag => clean(tag.data?.vistos_contact_id) !== clean(item.contactId))) {
      throw syncError("leadhub_profile_identity_conflict", "Aktuální integrační tag nepotvrdil jednoznačnou vazbu.");
    }
  }
  if (before.status === 200) {
    const tags = (before.payload.tags || []).filter(tag => tag?.name === TAG_NAME);
    const expected = tagPayload(item, true, "", safety).tag.data;
    if ((linked || ((!item.firstName || before.payload.credentials.first_name === item.firstName)
      && (!item.lastName || before.payload.credentials.last_name === item.lastName)))
      && tags.length === 1 && tagDataMatches(tags[0].data, expected)) {
      return { action: "no_change", ...safety, readback: true };
    }
  }
  // Identity, subscriptions, suppression and exact resulting data were read
  // above. A proven NO_CHANGE performs no mutation and needs no write gate.
  // Every actual profile/tag write still requires the campaign safety check.
  await readCampaignSafety(env);
  const action = before.status === 404 ? "created" : "updated";
  const profileNeedsWrite = !linked && (before.status === 404 || (item.firstName && before.payload.credentials.first_name !== item.firstName)
    || (item.lastName && before.payload.credentials.last_name !== item.lastName));
  if (profileNeedsWrite) {
    await beforeWrite(safety, { action });
    await acceptedProfileWrite(env, "/profiles", {
    method: "PUT",
    body: {
      user_id: profileUserId(item.contactId),
      email_address: email,
      ...(item.firstName ? { first_name: item.firstName } : {}),
      ...(item.lastName ? { last_name: item.lastName } : {})
    }
    }, safety, beforeWrite, "PROFILE_ACCEPTED");
  // This intermediate readback/safety check belongs to a credentials WRITE.
  // With tag-only work no intervening mutation occurred: the initial identity
  // and safety reads already are the before-write evidence.
  const profileReadback = await readbackProfile(env, email, payload =>
    profileIdentityMatches(payload, item)
    && (linked || ((!item.firstName || payload.credentials.first_name === item.firstName)
      && (!item.lastName || payload.credentials.last_name === item.lastName))));
  if (!profileReadback) {
    const error = new Error("Identita nebo atributy profilu nebyly po zápisu potvrzené.");
    error.code = "leadhub_profile_identity_readback_failed";
    error.status = 502;
    throw error;
  }
  assertSafetyUnchanged(safety, await subscriptionRead(env, email));
  if (!env.syncApiLimiter) await delay(1100, env, "campaignRateWait");
  await readCampaignSafety(env);
  }
  await beforeWrite(safety, { action });
  await acceptedProfileWrite(env, "/profiles/tags", {
    method: "POST",
    body: tagPayload(item, true, "", safety)
  }, safety, beforeWrite, "TAG_ACCEPTED");
  const readback = await readbackProfile(env, email, (payload) => {
    const tags = Array.isArray(payload?.tags) ? payload.tags.filter(row => clean(row?.name) === TAG_NAME) : [];
    const tag = tags[0];
    const expected = tagPayload(item, true, "", safety).tag.data;
    return profileIdentityMatches(payload, item)
      && tags.length === 1 && tagDataMatches(tag?.data, expected);
  });
  if (!readback) {
    const error = new Error("LeadHub profil nebyl po zápisu potvrzen zpětným čtením.");
    error.status = 502;
    error.code = "leadhub_profile_readback_failed";
    throw error;
  }
  assertSafetyUnchanged(safety, await subscriptionRead(env, email));
  return {
    action,
    subscriptions: safety.subscriptions,
    suppressed: safety.suppressed,
    readback: true
  };
}

async function deactivateProfile(env, item, reason, beforeWrite = async () => {}) {
  const email = clean(item.normalizedEmail);
  if (!email) {
    const error = new Error("Chybí adresa pro bezpečné ověření vyřazovaného profilu.");
    error.code = "leadhub_deactivation_identity_missing";
    error.status = 409;
    throw error;
  }
  const safety = await subscriptionRead(env, email);
  if (email) {
    const existing = await leadHubRequest(env, `/profiles/email-address/${encodeURIComponent(email)}`, { allow404: true });
    if (existing.status === 404) {
      return { action: "deactivated", subscriptions: safety.subscriptions, suppressed: safety.suppressed, readback: true, profileAlreadyAbsent: true };
    }
    if (!profileIdentityMatches(existing.payload, item)) {
      const error = new Error("Vyřazení by zasáhlo neověřenou identitu profilu.");
      error.code = "leadhub_deactivation_identity_conflict";
      error.status = 409;
      throw error;
    }
  }
  await readCampaignSafety(env);
  await beforeWrite(safety);
  await acceptedProfileWrite(env, "/profiles/tags", {
    method: "POST",
    body: tagPayload(item, false, reason || "FILTERED_OUT", safety)
  }, safety, beforeWrite, "TAG_ACCEPTED");
  if (email) {
    const readback = await readbackProfile(env, email, (payload) => {
      const tags = Array.isArray(payload?.tags) ? payload.tags : [];
      const tag = tags.find((row) => clean(row?.name) === TAG_NAME);
      return profileIdentityMatches(payload, item)
        && clean(tag?.data?.vistos_contact_id) === clean(item.contactId)
        && Number(tag?.data?.targeting_enabled) === 0;
    });
    if (!readback) {
      const error = new Error("Vyřazení LeadHub profilu nebylo potvrzeno zpětným čtením.");
      error.status = 502;
      error.code = "leadhub_profile_deactivation_readback_failed";
      throw error;
    }
  }
  assertSafetyUnchanged(safety, await subscriptionRead(env, email));
  return { action: "deactivated", subscriptions: safety.subscriptions, suppressed: safety.suppressed, readback: true };
}

function exclusionReasons(cleanup, contactId, email) {
  return (cleanup.exclusionsByReason || [])
    .filter((row) => (row.contactRecordIds || []).includes(contactId) || (email && (row.normalizedEmails || []).includes(email)))
    .map((row) => row.reason);
}

async function initializeState(env, scheduledAt) {
  const storage = bucket(env);
  const latest = await getJson(storage, AUDIT_LATEST_KEY);
  if (!latest?.runId) {
    const error = new Error("Chybí dokončený chráněný Contact/DNS snapshot.");
    error.status = 409;
    error.code = "vistos_leadhub_baseline_missing";
    throw error;
  }
  const [preparedSnapshot, preparedDns] = await Promise.all([
    storage.head(SYNC_SNAPSHOT_KEY),
    storage.head(SYNC_DNS_KEY)
  ]);
  if (Boolean(preparedSnapshot) !== Boolean(preparedDns)) {
    const error = new Error("Připravený synchronizační Contact snapshot a DNS mapa nejsou konzistentní.");
    error.status = 409;
    error.code = "vistos_leadhub_prepared_baseline_incomplete";
    throw error;
  }
  const checkpoint = (validDate(scheduledAt) || new Date()).toISOString();
  const state = {
    version: 1,
    status: "ACTIVE",
    initializedAt: checkpoint,
    checkpoint,
    baselineRunId: latest.runId,
    pending: [],
    profiles: {},
    totals: { created: 0, updated: 0, deactivated: 0, subscriptionChanges: 0, messagesSent: 0 },
    apiReadValidation: {
      profilesRead: null,
      subscriptionsRead: null,
      validatedAt: null,
      status: "deferred_until_first_profile_delta"
    },
    lastRun: { status: "checkpoint_initialized", finishedAt: checkpoint, sourceRows: 0, created: 0, updated: 0, deactivated: 0, readbackConfirmed: 0 }
  };
  if (preparedSnapshot && preparedDns) {
    await putJson(storage, SYNC_STATE_KEY, state);
  } else {
    const sourceSnapshot = await getJson(storage, `${AUDIT_PREFIX}/${latest.runId}/contact-snapshot.json`);
    const sourceDns = await getJson(storage, `${AUDIT_PREFIX}/${latest.runId}/dns-state.json`);
    if (!sourceSnapshot || !sourceDns) {
      const error = new Error("Chráněný Contact snapshot nebo DNS mapa nejsou dostupné.");
      error.status = 409;
      error.code = "vistos_leadhub_baseline_incomplete";
      throw error;
    }
    await Promise.all([
      putJson(storage, SYNC_SNAPSHOT_KEY, sourceSnapshot),
      putJson(storage, SYNC_DNS_KEY, sourceDns),
      putJson(storage, SYNC_STATE_KEY, state)
    ]);
  }
  return { ...state.lastRun, syncStatus: "ACTIVE", checkpoint, historicalProfilesImported: 0, apiReadValidation: state.apiReadValidation };
}

// A lease fences late writes; expiry only enables READ reconciliation.
// Unknown provider outcomes are never retried merely because time elapsed.
export async function withVistosLeadHubWriter(env, operation, kind) {
  const storage = bucket(env);
  const owner = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const lockRecord = { owner, startedAt, leaseVersion: 2,
    expiresAt: new Date(Date.now() + WRITER_BUDGET_MS).toISOString() };
  const previousObject = await storage.get(WRITER_LOCK_KEY);
  const previous = previousObject && await previousObject.json();
  const acquired = await storage.put(WRITER_LOCK_KEY, JSON.stringify(lockRecord), {
    onlyIf: new Headers(previous?.phase === "RELEASED"
      ? { "If-Match": previousObject.httpEtag } : { "If-None-Match": "*" }),
    httpMetadata: { contentType: "application/json" },
    customMetadata: { protected: "true", integration: "vistos-leadhub-profiles" }
  });
  if (!acquired) {
    const error = new Error("Integrační zapisovatel je obsazený nebo čeká na ověření předchozí operace.");
    error.status = 409;
    error.code = "vistos_leadhub_writer_locked";
    throw error;
  }
  const context = writerContext(storage, lockRecord);
  context.kind = kind;
  const scopedEnv = fencedWriterEnv(env, context);
  let completed = false;
  let result, failure;
  try {
    if (kind) await writeAttempt(scopedEnv.R2_ARCHIVE, { batchId: owner, kind, startedAt,
      expiresAt: lockRecord.expiresAt, status: "PROCESSING", retryCount: 0 });
    result = await operation(context, scopedEnv);
    completed = true;
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Diagnostics must not turn a confirmed batch into a replay, or prevent
    // cleanup. A killed process leaves the durable PROCESSING attempt + lease.
    if (kind) try { await writeAttempt(scopedEnv.R2_ARCHIVE, attemptSummary(context, result, failure)); }
    catch { console.error("vistos_leadhub_profile_sync.attempt_persist_failed", { batchId: owner }); }
    if (Date.now() < context.deadline) {
      const object = await storage.get(WRITER_LOCK_KEY);
      const lock = object && await object.json();
      if (lock?.owner === owner && !lock.phase && Date.now() < context.deadline) {
        if (completed || !context.sideEffectsStarted) await releaseWriter(storage, context);
        else await storage.put(WRITER_LOCK_KEY, JSON.stringify({ ...lock,
          terminal: true, terminalAt: new Date().toISOString() }), {
          onlyIf: new Headers({ "If-Match": object.httpEtag }), httpMetadata: { contentType: "application/json" }
        });
      }
    }
  }
}

export async function runVistosLeadHubProfileSync(env, options = {}) {
  const heldLock = await getJson(bucket(env), WRITER_LOCK_KEY);
  if (heldLock && recoveryDue(heldLock)) return recoverVistosWriter(env, heldLock);
  return withVistosLeadHubWriter(env, (writer, scopedEnv) => runProfileSyncUnlocked(scopedEnv, options, writer), "sync");
}

// CSV uses the SAME identity reservations, source snapshot, limiter and ledger.
// This step never writes a LeadHub profile/tag/subscription. The standard UI
// imports only a frozen, checked batch; an explicit receipt starts READ adoption.
function csvFirstName(value) {
  const name = clean(value);
  return /^(pan|pane|paní|pani|slečna|slecna|pán|pánové|panove|mr|mrs|ms)\.?$/iu.test(name) ? "" : name;
}

function csvReservationMatches(batch, item) {
  return Boolean(batch?.items?.some(entry => !["SKIP", "ADOPTED"].includes(entry.status)
    && (entry.contactId === item.contactId || entry.normalizedEmail === item.normalizedEmail)));
}

function csvSummary(batch) {
  return { mode: "csv-step", status: batch?.phase || "NOT_REQUESTED", batchId: batch?.id || null,
    scope: batch?.scope || "sample", reserved: batch?.items?.length || 0,
    counts: (batch?.items || []).reduce((counts, item) => {
      counts[item.status] = (counts[item.status] || 0) + 1; return counts;
    }, {}), preparedKey: batch?.preparedKey || null, validUntil: batch?.validUntil || null,
    profileWrites: 0, checkpointChanged: false, messagesSent: 0, sendAllowed: false };
}

// A whole-remainder CSV is prepared over many resumable READ blocks. The
// per-address safety observations remain dated evidence, never re-labelled as
// fresh. A SECOND complete identity export is required after those reads, and
// current delta intents must still match before a file can be armed.
function csvCurrentSourceMatches(state, item, pendingById) {
  const pending = pendingById.get(item.contactId);
  return pending?.desired === "active" && pending.normalizedEmail === item.normalizedEmail
    && pending.rowHash === item.rowHash && !state.profiles?.[item.contactId]?.synced
    && !state.quarantinedIdentities?.[item.contactId];
}

async function prepareCsvFile(storage, state, batch) {
  const checked = batch.items.filter(entry => entry.status === "CHECKED");
  if (!checked.length) { batch.phase = "EMPTY"; return; }
  if (checked.some(item => item.beforeSafety?.suppressed !== false
    || !Array.isArray(item.beforeSafety?.subscriptions) || item.beforeSafety.subscriptions.length)) {
    throw syncError("csv_safety_evidence_missing", "CSV obsahuje chybějící nebo nebezpečnou kontrolu odběrů a blokací.");
  }
  const firstCheck = Math.min(...checked.map(entry => Date.parse(entry.checkedAt)));
  const lastCheck = Math.max(...checked.map(entry => Date.parse(entry.checkedAt)));
  if (![firstCheck, lastCheck].every(Number.isFinite)) throw syncError("csv_safety_evidence_missing", "Chybí čas kontroly odběrů a blokací.");
  const validatedAt = batch.scope === "remaining" ? Date.parse(batch.finalIdentityRequestedAt) : firstCheck;
  if (!Number.isFinite(validatedAt)) throw syncError("csv_final_identity_missing", "Chybí závěrečný úplný export identit.");
  batch.validUntil = new Date(validatedAt + 30 * 60000).toISOString();
  batch.preparedKey = `${SYNC_PREFIX}/csv/${batch.id}/prepared.json`;
  await putJson(storage, batch.preparedKey, { workspaceId: "8d8bf07372ad4244877308cbd94c8e78", batchId: batch.id,
    scope: batch.scope || "sample", validUntil: batch.validUntil,
    safetyReadStartedAt: new Date(firstCheck).toISOString(), safetyReadFinishedAt: new Date(lastCheck).toISOString(),
    finalIdentityCheckedAt: batch.finalIdentityCheckedAt || null,
    finalIdentityRequestedAt: batch.finalIdentityRequestedAt || null, sourceCheckpoint: state.checkpoint,
    format: ["user_id", "email", "firstname", "lastname"],
    rows: checked.map(entry => [profileUserId(entry.contactId), entry.normalizedEmail, entry.firstName, entry.lastName]),
    subscribe: false, unsubscribe: false, blacklist: false, tags: false, sendAllowed: false });
  batch.phase = "READY";
}

async function csvReadBlock(items, wholeRemainder, read) {
  const startedAt = Date.now();
  const limit = wholeRemainder ? CSV_READ_BLOCK_LIMIT : 5;
  const budgetMs = wholeRemainder ? CSV_READ_BLOCK_BUDGET_MS : 20000;
  let cursor = 0, failed;
  await Promise.all(Array.from({ length: wholeRemainder ? 3 : 1 }, async () => {
    while (!failed && cursor < Math.min(limit, items.length) && Date.now() - startedAt < budgetMs) {
      const item = items[cursor++];
      try { await read(item); } catch (error) { failed ||= error; }
    }
  }));
  // Drain all started reads before persisting state or handing the common
  // limiter to delta. No detached promises and no parallel profile writes.
  if (failed) throw failed;
}

async function csvExportProfiles(response) {
  if (!response.body) throw syncError("csv_export_empty", "Export nemá tělo odpovědi.");
  const reader = response.body.pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const profiles = []; let buffered = "", bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 24 * 1024 * 1024) throw syncError("csv_export_too_large", "Export přesáhl bezpečný paměťový rozsah.");
      buffered += decoder.decode(chunk.value, { stream: true });
      const lines = buffered.split("\n"); buffered = lines.pop();
      for (const line of lines) if (line.trim()) profiles.push(JSON.parse(line));
    }
    buffered += decoder.decode();
    if (buffered.trim()) profiles.push(JSON.parse(buffered));
    return profiles;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function validateCsvReadback(state, item, profile, safety) {
  if (item.status !== "CHECKED" || profile.status !== 200
    || !profileIdentityMatches(profile.payload, item)
    || clean(profile.payload?.credentials?.first_name) !== item.firstName
    || clean(profile.payload?.credentials?.last_name) !== item.lastName) {
    throw syncError("csv_identity_readback_unverified", "CSV profil nepotvrdil přesnou identitu a jména; žádný zápis se neopakuje.");
  }
  assertSafetyUnchanged(item.beforeSafety, safety);
  if (state.profiles?.[item.contactId]?.synced) throw syncError("csv_ledger_identity_conflict", "Rezervovanou CSV identitu už vlastní jiná operace.");
}

function adoptCsvItem(state, batch, item, profile, safety, now) {
  if (item.status === "ADOPTED") return;
  validateCsvReadback(state, item, profile, safety);
  state.profiles ||= {};
  state.profiles[item.contactId] = { synced: true, active: false, email: item.normalizedEmail,
    rowHash: item.rowHash, sourceModified: item.sourceModified, businessFlags: null,
    ...safety, lastSyncedAt: now, csvBatchId: batch.id, profileOnly: true };
  // Keep this profile in the ordinary writer, which rereads the CURRENT
  // source before tags/targeting. CSV never promotes stale business flags.
  state.pending = (state.pending || []).filter(pending => pending.contactId !== item.contactId);
  state.pending.push({ ...item, status: undefined, beforeSafety: undefined, desired: "active",
    manifestAction: "UPDATE", profileAlreadyCreated: true, historical: true });
  state.totals ||= {};
  state.totals.created = (state.totals.created || 0) + 1;
  state.historicalImport.created = (state.historicalImport.created || 0) + 1;
  item.status = "ADOPTED"; item.adoptedAt = now; item.afterSafety = safety;
}

export async function stepVistosLeadHubCsvImport(env, options = {}) {
  const id = clean(options.batchId);
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(id)) throw syncError("csv_batch_id_invalid", "Chybí jednoznačné ID CSV dávky.");
  return withVistosLeadHubWriter(env, async (writer, scopedEnv) => {
    env = scopedEnv;
    const storage = bucket(env);
    const state = await getJson(storage, SYNC_STATE_KEY);
    if (!state?.historicalImport || !state.snapshotKey || state.safetyIncident) {
      throw syncError("csv_coordinator_unavailable", "CSV vyžaduje existující bezpečnou integrační evidenci.");
    }
    let batch = state.csvBatch;
    if (batch && batch.id !== id && !["ADOPTED", "EMPTY", "QUARANTINED"].includes(batch.phase)) {
      throw syncError("csv_previous_batch_unresolved", "Předchozí CSV dávka není ověřená; rezervace nelze obejít.");
    }
    if (!batch || batch.id !== id) {
      if (batch) await putJson(storage, `${SYNC_PREFIX}/csv/${batch.id}/receipt.json`, batch);
      const emails = new Set(), ids = new Set();
      const items = [];
      for (const pending of state.pending || []) {
        const checked = state.manifestIdentityChecks?.[pending.contactId];
        if (pending.desired !== "active" || !pending.historical || state.profiles?.[pending.contactId]?.synced
          || pending.profileAlreadyCreated || checked?.action !== "CREATE" || checked.email !== pending.normalizedEmail
          || Object.entries(state.quarantinedIdentities || {}).some(([contactId, entry]) => contactId === pending.contactId || entry.email === pending.normalizedEmail)
          || state.profileReadRejections?.[pending.contactId]) continue;
        if (emails.has(pending.normalizedEmail) || ids.has(pending.contactId)) throw syncError("csv_source_collision", "CSV výběr obsahuje kolizi.");
        const firstName = csvFirstName(pending.firstName), lastName = clean(pending.lastName);
        if ((!firstName && !lastName) || [firstName, lastName].some(name => [...name].length > 50)) continue;
        emails.add(pending.normalizedEmail); ids.add(pending.contactId);
        // Do not duplicate derived targeting/queue metadata for thousands of
        // reserved rows. The ordinary writer rebuilds it from current data.
        items.push({ contactId: pending.contactId, normalizedEmail: pending.normalizedEmail,
          sourceModified: pending.sourceModified, rowHash: pending.rowHash,
          desired: "active", historical: true, firstName, lastName, status: "RESERVED" });
        if (options.scope !== "remaining" && items.length >= Math.max(1, Math.min(20, Number(options.batchSize) || 5))) break;
      }
      batch = state.csvBatch = { id, phase: items.length ? "WORKSPACE" : "EMPTY", items,
        scope: options.scope === "remaining" ? "remaining" : "sample",
        sourceSnapshotKey: state.snapshotKey, checkpointAtReservation: state.checkpoint,
        reservedAt: new Date().toISOString(), sendAllowed: false };
      await putJson(storage, SYNC_STATE_KEY, state);
      return csvSummary(batch);
    }
    if (["ADOPTED", "EMPTY", "BLOCKED", "QUARANTINED"].includes(batch.phase)) return csvSummary(batch);
    if (["READY", "ARMED"].includes(batch.phase) && options.submittedBatchId !== id && options.armBatchId !== id) return csvSummary(batch);
    env = { ...env, syncWriter: writer, syncApiLimiter: createApiLimiter(storage, await getJson(storage, RATE_STATE_KEY) || {}) };
    try {
      if (batch.phase === "WORKSPACE") {
        await assertLeadHubWorkspace(env);
        batch.phase = "EXPORT";
      } else if (batch.phase === "EXPORT") {
        const job = await leadHubRequest(env, "/segments/query/profiles", { method: "POST", body: { segments: [{ targetingBlocks: [] }] } });
        if (job.status !== 202 || !clean(job.payload?.job_id)) throw syncError("csv_export_not_accepted", "CSV export profilů nebyl přijat.");
        batch.exportJobId = job.payload.job_id; batch.exportRequestedAt = new Date().toISOString(); batch.phase = "EXPORT_WAIT";
      } else if (batch.phase === "EXPORT_WAIT") {
        const job = await leadHubRequest(env, `/jobs/${encodeURIComponent(batch.exportJobId)}`);
        if (job.status !== 200 || job.payload?.job_id !== batch.exportJobId || job.payload?.errors?.length
          || !["waiting", "processing", "done"].includes(job.payload?.state)) throw syncError("csv_export_unverified", "Úplný CSV export identit není ověřen.");
        if (job.payload.state === "done") {
          const config = leadHubConfig(env);
          await env.syncApiLimiter("jobRead", env);
          const response = await fetch(`${config.baseUrl}/jobs/${encodeURIComponent(batch.exportJobId)}/result`, {
            headers: { Authorization: config.token }, signal: AbortSignal.timeout(20000) });
          if (response.status === 429) {
            const error = syncError("csv_export_rate_limited", "Výsledek exportu čeká na limit API.", 503);
            error.retryAfterSeconds = retryAfterSeconds(response.headers.get("retry-after"));
            env.syncApiLimiter.pause("jobRead", error); throw error;
          }
          if (!response.ok) throw syncError("csv_export_download_failed", "Výsledek exportu není dostupný.");
          const profiles = await csvExportProfiles(response);
          const manifest = buildLeadHubImportManifest(batch.items, profiles, { workspaceId: "8d8bf07372ad4244877308cbd94c8e78",
            sourceRunId: state.baselineRunId, sourceCount: batch.items.length, exportCount: profiles.length,
            exportState: "done", exportJobId: batch.exportJobId, allProfiles: true });
          if (manifest.status !== "PLANNED") throw syncError("csv_manifest_unverified", "CSV manifest neprošel kontrolou úplnosti.");
          const manifestById = new Map(manifest.items.map(entry => [entry.contactId, entry]));
          const pendingById = new Map(state.pending.map(entry => [entry.contactId, entry]));
          for (const item of batch.items) {
            if (item.status === "SKIP") continue;
            const match = manifestById.get(item.contactId);
            if (!match || match.action !== "CREATE") { item.status = "SKIP"; item.reason = `CSV_EXISTING_OR_COLLIDING_IDENTITY:${match?.reason || "MISSING"}`; }
            else if (batch.finalExport && !csvCurrentSourceMatches(state, item, pendingById)) {
              item.status = "SKIP"; item.reason = "CSV_SOURCE_CHANGED_DURING_PREPARATION";
            }
          }
          const suffix = batch.finalExport ? "final-" : "";
          await putJson(storage, `${SYNC_PREFIX}/csv/${id}/${suffix}export.json`, profiles);
          await putJson(storage, `${SYNC_PREFIX}/csv/${id}/${suffix}manifest.json`, manifest);
          batch.exportCompletedAt = new Date().toISOString();
          if (batch.finalExport) {
            batch.finalIdentityCheckedAt = batch.exportCompletedAt;
            batch.finalIdentityRequestedAt = batch.exportRequestedAt;
            batch.finalIdentityJobId = batch.exportJobId;
            await prepareCsvFile(storage, state, batch);
          } else batch.phase = "PREFLIGHT";
        }
      } else if (batch.phase === "PREFLIGHT") {
        const items = batch.items.filter(entry => entry.status === "RESERVED");
        if (items.length) {
          const snapshot = await getJson(storage, state.snapshotKey);
          const columns = contactReadColumns(snapshot);
          const session = await loginVistosExecute(env);
          const rowsById = new Map(snapshot.rows.map(entry => [clean(entry.Id), entry]));
          const pendingById = new Map(state.pending.map(entry => [entry.contactId, entry]));
          await csvReadBlock(items, batch.scope === "remaining", async item => {
          const row = rowsById.get(item.contactId);
          const pending = pendingById.get(item.contactId);
          const latest = await getVistosById(env, session, "Contact", item.contactId, columns);
          if (!row || fingerprint(row) !== item.rowHash || clean(latest.row?.Id) !== item.contactId || pending?.desired !== "active" || pending.rowHash !== item.rowHash
            || sourceValues(row, columns) !== sourceValues(latest.row, columns)) {
            item.status = "SKIP"; item.reason = "CSV_SOURCE_CHANGED";
          } else {
            let profile;
            try {
              profile = await leadHubRequest(env, `/profiles/email-address/${encodeURIComponent(item.normalizedEmail)}`, { allow404: true, profilePreflight: true });
            } catch (error) {
              if (!canIsolateProfileReadRejection(error, item, state.profiles?.[item.contactId]?.synced, false)) throw error;
              item.status = "SKIP"; item.reason = "CSV_PROFILE_READ_REJECTED_422";
              state.profileReadRejections ||= {};
              state.profileReadRejections[item.contactId] = { email: item.normalizedEmail, rowHash: item.rowHash,
                reason: item.reason, checkedAt: new Date().toISOString() };
              return;
            }
            const safety = await subscriptionRead(env, item.normalizedEmail);
            if (profile.status !== 404 || safety.suppressed || safety.subscriptions.length) {
              item.status = "SKIP"; item.reason = "CSV_NOT_NEW_EMPTY_UNBLOCKED_PROFILE";
            } else { item.beforeSafety = safety; item.checkedAt = new Date().toISOString(); item.status = "CHECKED"; }
          }
          });
        } else {
          const checked = batch.items.filter(entry => entry.status === "CHECKED");
          if (!checked.length) batch.phase = "EMPTY";
          else if (batch.scope === "remaining") { batch.finalExport = true; batch.phase = "EXPORT"; }
          else await prepareCsvFile(storage, state, batch);
        }
      } else if (batch.phase === "READY" && options.armBatchId === id) {
        if (batch.scope === "remaining" && (!batch.finalIdentityJobId
          || !Number.isFinite(Date.parse(state.checkpoint)) || Date.now() - Date.parse(state.checkpoint) > 5 * 60000)) {
          throw syncError("csv_live_delta_unverified", "CSV vyžaduje závěrečný úplný export a aktuální návaznost delty.");
        }
        const pendingById = new Map(state.pending.map(entry => [entry.contactId, entry]));
        if (Date.now() >= Date.parse(batch.validUntil) || !batch.items.filter(entry => entry.status === "CHECKED").every(entry =>
          csvCurrentSourceMatches(state, entry, pendingById))) {
          throw syncError("csv_preflight_expired_or_changed", "CSV se nesmí nahrát: kontrola vypršela nebo se změnil zdroj.");
        }
        await readCampaignSafety(env);
        batch.phase = "ARMED"; batch.armedAt = new Date().toISOString();
      } else if (batch.phase === "ARMED" && options.submittedBatchId === id) {
        if (!clean(options.receipt)) throw syncError("csv_receipt_missing", "Chybí doložený výsledek standardního CSV průvodce.");
        batch.receipt = clean(options.receipt); batch.phase = "VERIFY"; batch.submittedObservedAt = new Date().toISOString();
      } else if (batch.phase === "VERIFY") {
        const items = batch.items.filter(entry => entry.status === "CHECKED")
          .sort((left, right) => String(left.lastCheckedAt || "").localeCompare(String(right.lastCheckedAt || "")));
        if (!items.length) batch.phase = batch.items.some(item => item.status === "QUARANTINED") ? "QUARANTINED" : "ADOPTED";
        else {
          await csvReadBlock(items, batch.scope === "remaining", async item => {
          const profile = await leadHubRequest(env, `/profiles/email-address/${encodeURIComponent(item.normalizedEmail)}`, { allow404: true });
          if (profile.status === 404) {
            item.lastReadback = "NOT_FOUND"; item.lastCheckedAt = new Date().toISOString();
            // A missing result is NOT a failed import that may be retried.
            // Explicitly isolate an old uncertain UI submission and preserve
            // both identities permanently, allowing independent batches only.
            if (options.quarantineBatchId === id && batch.receipt?.startsWith("UI_SUBMIT_OUTCOME_UNKNOWN_")
              && Date.parse(batch.submittedObservedAt) < Date.now() - 24 * 60 * 60000) {
              item.status = "QUARANTINED"; item.reason = "CSV_SUBMISSION_UNVERIFIED";
              state.quarantinedIdentities ||= {};
              state.quarantinedIdentities[item.contactId] = { email: item.normalizedEmail,
                reason: item.reason, csvBatchId: id, quarantinedAt: item.lastCheckedAt, operationOutcome: "UNVERIFIED" };
              state.pending = state.pending.filter(pending => pending.contactId !== item.contactId && pending.normalizedEmail !== item.normalizedEmail);
            }
          }
          else {
            const safety = await subscriptionRead(env, item.normalizedEmail);
            validateCsvReadback(state, item, profile, safety);
            const checkedAt = new Date().toISOString();
            await putJson(storage, `${SYNC_PREFIX}/csv/${id}/readbacks/${item.contactId}.json`, {
              checkedAt, profile: profile.payload, beforeSafety: item.beforeSafety, afterSafety: safety,
              status: "PROFILE_READBACK_CONFIRMED", targetingPending: true, profileWrites: 0 });
            adoptCsvItem(state, batch, item, profile, safety, checkedAt);
          }
          });
        }
      }
    } catch (error) {
      if (["csv_identity_readback_unverified", "csv_ledger_identity_conflict", "leadhub_subscription_or_suppression_changed"].includes(error.code)) {
        batch.phase = "BLOCKED"; batch.error = error.code;
        state.safetyIncident = { code: error.code, at: new Date().toISOString() };
      }
      throw error;
    } finally {
      await putJson(storage, SYNC_STATE_KEY, state);
      await env.syncApiLimiter.persist();
    }
    return csvSummary(batch);
  });
}

// The import and delta share the lock, queue, identity ownership and commit.
// This is not a rewind: the new observed capture replaces an obsolete baseline
// only after its complete ID set and the capture-time changes were verified.
export async function executeVistosLeadHubHistoricalImport(env, options = {}) {
  const heldLock = await getJson(bucket(env), WRITER_LOCK_KEY);
  if (heldLock && recoveryDue(heldLock)) return recoverVistosWriter(env, heldLock);
  return withVistosLeadHubWriter(env, async (writer, scopedEnv) => {
    env = scopedEnv;
    const storage = bucket(env);
    const prepared = await getJson(storage, IMPORT_STATE_KEY);
    if (prepared?.phase !== "MANIFEST_READY") throw syncError("historical_manifest_not_ready", "Úplný manifest zatím není připraven.");
    let state = await getJson(storage, SYNC_STATE_KEY);
    if (!state || !validDate(state.checkpoint)) throw syncError("historical_checkpoint_missing", "Chybí platný produkční checkpoint.");
    if (!state.historicalImport) {
      const [manifest, selection, snapshot, dns] = await Promise.all([
        getJson(storage, prepared.manifestKey), getJson(storage, `${prepared.prefix}/selection.json`),
        getJson(storage, `${prepared.prefix}/snapshot.json`), getJson(storage, `${prepared.prefix}/dns.json`)
      ]);
      if (manifest?.status !== "PLANNED" || selection?.status !== "COMPLETE"
        || !validDate(snapshot?.captureStartedAt) || !validDate(snapshot?.changesThrough)
        || new Date(snapshot.changesThrough) < new Date(state.checkpoint)
        || !dns?.results || Object.keys(state.profiles || {}).length || state.pending?.length) {
        throw syncError("historical_adoption_conflict", "Výchozí stav nelze bezpečně převzít; není dovoleno přepsat rozpracované operace.");
      }
      await assertLeadHubWorkspace(env);
      await readCampaignSafety(env);
      const byId = new Map(selection.dataOnly.map(item => [clean(item.contactId), item]));
      const rows = new Map(snapshot.rows.map(row => [clean(row.Id), row]));
      state.pending = manifest.items.filter(item => item.action !== "SKIP").map(entry => {
        const selected = byId.get(entry.contactId), row = rows.get(entry.contactId);
        if (!selected || !row || selected.normalizedEmail !== entry.normalizedEmail) throw syncError("historical_manifest_source_mismatch", "Manifest neodpovídá chráněnému výběru.");
        return { ...selected, desired: "active", sourceModified: clean(row.Modified), rowHash: fingerprint(row),
          historical: true, manifestAction: entry.action, manifestExportId: prepared.exportJobId };
      });
      state.historicalImport = { id: prepared.id, status: "CANARY_PENDING", planned: manifest.counts,
        sourceRows: snapshot.rows.length, eligibleEmails: selection.dataOnly.length,
        checkpointBeforeAdoption: state.checkpoint, captureStartedAt: snapshot.captureStartedAt,
        captureFinishedAt: snapshot.captureFinishedAt, changesThrough: snapshot.changesThrough,
        historicalEventsRecovered: false, created: 0, updated: 0, skipped: 0, readbackConfirmed: 0,
        remaining: state.pending.length, startedAt: new Date().toISOString(), sendAllowed: false };
      state.manifestIdentityChecks = Object.fromEntries(manifest.items.map(item => [item.contactId,
        { action: item.action, email: item.normalizedEmail, reason: item.reason, exportJobId: prepared.exportJobId }]));
      state.checkpoint = snapshot.changesThrough;
      state.snapshotKey = `${prepared.prefix}/snapshot.json`; state.dnsKey = `${prepared.prefix}/dns.json`;
      state.baselineRunId = prepared.id;
      state.status = "IMPORT_CANARY_PENDING";
      await putJson(storage, SYNC_STATE_KEY, state);
      return { mode: "execute-import", status: state.status, historicalImport: state.historicalImport, profileWrites: 0, sendAllowed: false };
    }
    if (state.historicalImport.id !== prepared.id) throw syncError("historical_import_identity_conflict", "Evidence importu patří jinému manifestu.");
    const summary = await runProfileSyncUnlocked(env, { ...options,
      batchLimit: state.historicalImport.readbackConfirmed ? IMPORT_BATCH_LIMIT : 1 }, writer, state);
    // The same exclusive writer already committed this exact in-memory state.
    // Do not download the large ledger again before releasing its lock.
    return { ...summary, mode: "execute-import", historicalImport: state.historicalImport, sendAllowed: false };
  }, "execute-import");
}

// A complete committed batch may lose its final lock cleanup. Prove the whole
// batch, not just one accepted operation or elapsed time, before releasing it.
async function committedBatchReceipt(storage, state, lock, verified, listedCount) {
  const run = state.lastRun;
  if (state.safetyIncident || run?.status !== "completed" || !verified.length
    || verified.length !== listedCount || state.checkpoint !== run.sourceThrough
    || !(Date.parse(lock.startedAt) <= Date.parse(run.startedAt))
    || !(Date.parse(run.startedAt) <= Date.parse(run.finishedAt))
    || !(Date.parse(run.finishedAt) < Date.now() - 120000)
    || verified.length !== run.readbackConfirmed
    || new Set(verified.map(entry => entry.operation.contactId)).size !== verified.length
    || !verified.every(({ operation, alreadyCommitted, result }) => alreadyCommitted
      && operation.writer === lock.owner && operation.status === "READBACK_CONFIRMED"
      && Date.parse(operation.timings?.startedAt) >= Date.parse(run.startedAt)
      && Date.parse(operation.finishedAt) >= Date.parse(operation.timings?.startedAt)
      && Date.parse(operation.finishedAt) <= Date.parse(run.finishedAt)
      && result.identityMatches && result.namesMatch && result.tagMatches && result.safetyUnchanged)) return null;
  for (const action of ["created", "updated", "deactivated", "no_change"]) {
    if (verified.filter(entry => entry.operation.action === action).length !== run[action]) return null;
  }
  if (verified.some(entry => !["created", "updated", "deactivated", "no_change"].includes(entry.operation.action))) return null;
  if (run.writerOwner !== undefined) {
    if (run.writerOwner !== lock.owner || !Array.isArray(run.committedContactIds)
      || JSON.stringify([...run.committedContactIds].sort()) !== JSON.stringify(verified.map(entry => entry.operation.contactId).sort())) return null;
  }
  // Older runs have no owner receipt. Require their independently persisted
  // complete run record as well as owner-scoped journals and exact ledger match.
  const recorded = await getJson(storage, `${SYNC_PREFIX}/runs/${run.sourceThrough.replace(/[:.]/g, "-")}.json`);
  // Storage timing metrics continue accumulating while these two records are
  // persisted. Compare the immutable completion receipt, not those timings.
  const fields = ["status", "writerOwner", "committedContactIds", "startedAt", "finishedAt", "sourceThrough",
    "created", "updated", "deactivated", "no_change", "skipped", "readbackConfirmed"];
  return recorded && fields.every(field => JSON.stringify(recorded[field]) === JSON.stringify(run[field])) ? run : null;
}

// Recovery itself has a lease and a CAS claim. Crashing before/after the
// ledger commit or the receipt is safe: the next claim repeats GETs and uses
// reconciledOperations to avoid double adoption. No incident-specific owner.
async function recoverVistosWriter(env, lock) {
  const storage = bucket(env);
  const object = await storage.get(WRITER_LOCK_KEY);
  const live = object && await object.json();
  if (!live || JSON.stringify(live) !== JSON.stringify(lock) || !recoveryDue(live)) {
    throw syncError("writer_reconciliation_changed", "Dávku již převzal jiný běh.");
  }
  const claim = { ...live, phase: "RECONCILING", claimId: crypto.randomUUID(),
    claimedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + WRITER_BUDGET_MS).toISOString(),
    nextAttemptAt: null, retryCount: (live.retryCount || 0) + 1 };
  const acquired = await storage.put(WRITER_LOCK_KEY, JSON.stringify(claim), {
    onlyIf: new Headers({ "If-Match": object.httpEtag }), httpMetadata: { contentType: "application/json" }
  });
  if (!acquired) throw syncError("writer_reconciliation_changed", "Dávku již převzal jiný běh.");
  const writer = writerContext(storage, claim);
  writer.kind = "recovery";
  const scopedEnv = fencedWriterEnv(env, writer);
  scopedEnv.syncApiLimiter = env.syncApiLimiter || createApiLimiter(scopedEnv.R2_ARCHIVE,
    await getJson(scopedEnv.R2_ARCHIVE, RATE_STATE_KEY) || {});
  try {
    await writeAttempt(scopedEnv.R2_ARCHIVE, { batchId: lock.owner, kind: "recovery", status: "RECONCILING",
      startedAt: lock.startedAt, retryCount: claim.retryCount, claimedAt: claim.claimedAt, expiresAt: claim.expiresAt });
    const result = await inspectRetainedWriter(scopedEnv, claim);
    result.batchId = lock.owner;
    result.batchSize = result.checks?.length || 0;
    result.retryCount = claim.retryCount;
    // Record diagnostics BEFORE releasing the claim; no stale completion can
    // overwrite a newer batch's status afterwards.
    await scopedEnv.syncApiLimiter.persist();
    await writeAttempt(scopedEnv.R2_ARCHIVE, attemptSummary(writer, result));
    await releaseWriter(storage, writer);
    return { ...result, lockReleased: true };
  } catch (error) {
    // Only transient READ/storage errors retain the batch for bounded backoff.
    // Identity/data mismatches are durable per-record quarantine below.
    try {
      await writeAttempt(scopedEnv.R2_ARCHIVE, { ...attemptSummary(writer, {}, error), retryCount: claim.retryCount });
      await writer.assertActive();
      const current = await storage.get(WRITER_LOCK_KEY);
      const retryMs = Math.max(60000, Math.min(900000, 60000 * 2 ** Math.min(claim.retryCount - 1, 4)),
        (error.retryAfterSeconds || 0) * 1000);
      await storage.put(WRITER_LOCK_KEY, JSON.stringify({ ...claim, phase: "RECOVERY_RETRY",
        reason: error.code || "recovery_read_failed", nextAttemptAt: new Date(Date.now() + retryMs).toISOString() }), {
        onlyIf: new Headers({ "If-Match": current.httpEtag }), httpMetadata: { contentType: "application/json" }
      });
    } catch { /* Expired/interrupted claims are recovered after their lease. */ }
    throw error;
  }
}

// READ reconciliation never retries provider writes.
async function inspectRetainedWriter(env, lock) {
  const storage = bucket(env);
  const state = await getJson(storage, SYNC_STATE_KEY);
  const listed = await storage.list({ prefix: `${SYNC_PREFIX}/operations/${lock.owner}/`, limit: 100 });
  if (listed.truncated) throw syncError("writer_journal_incomplete", "Neuzavřený deník není úplný.");
  if (!state) throw syncError("writer_ledger_missing", "Chybí trvalý stav přerušené dávky.");
  if (state.safetyIncident) throw syncError("safety_incident_unresolved", "Bezpečnostní incident vyžaduje prověření.");
  if (!listed.objects.length) {
    const rechecked = await storage.list({ prefix: `${SYNC_PREFIX}/operations/${lock.owner}/`, limit: 100 });
    if (rechecked.truncated || rechecked.objects.length) throw syncError("writer_reconciliation_changed", "Deník se během obnovy změnil.");
    await putJson(storage, `${SYNC_PREFIX}/reconciliation/${lock.owner}/settled.json`, {
      settledAt: new Date().toISOString(), reason: "OBSERVED_READ_ONLY_INTERRUPTION",
      batchId: lock.owner, retryCount: lock.retryCount, profileWrites: 0, ledgerWrites: 0,
      journalEntries: 0, checkpointChanged: false, csvReservationsChanged: false
    });
    return { mode: "execute-import", status: "READ_ONLY_INTERRUPTION_RECOVERED",
      profileWrites: 0, ledgerWrites: 0, checkpointChanged: false, sendAllowed: false };
  }
  const checks = [];
  const verified = [];
  const journalVersions = new Map();
  let noWriteJournals = 0;
  for (const object of listed.objects) {
    const operation = await getJson(storage, object.key);
    journalVersions.set(object.key, JSON.stringify(operation));
    // WRITE_INTENT is durably recorded before any provider request. These
    // earlier/explicitly rejected stages therefore cannot contain an accepted
    // mutation and must not obstruct recovery of another independent profile.
    if (["INTENT", "SKIP", "REQUEST_REJECTED", "RETRY_SAFE"].includes(operation.status)) {
      noWriteJournals++;
      checks.push({ stage: "NO_PROVIDER_WRITE", status: operation.status });
      continue;
    }
    const tracked = state.profiles?.[operation.contactId];
    const alreadyCommitted = operation.status === "READBACK_CONFIRMED" && tracked?.synced === true
      && tracked.email === operation.normalizedEmail && tracked.rowHash === operation.rowHash
      && tracked.sourceModified === operation.sourceModified
      && tracked.active === (operation.desired === "active")
      && JSON.stringify(tracked.businessFlags || null) === JSON.stringify(operation.businessFlags || null)
      && JSON.stringify({ subscriptions: tracked.subscriptions, suppressed: tracked.suppressed }) === JSON.stringify(operation.afterSafety);
    const pendingItem = (state.pending || []).find(entry => entry.contactId === operation.contactId);
    const item = pendingItem || { ...operation, firstName: operation.firstName || "", lastName: operation.lastName || "" };
    if (!item.contactId || !operation.normalizedEmail) throw syncError("writer_journal_invalid", "Deník postrádá identitu kontaktu.");
    let profile, safety, readError, readFailure;
    try {
      profile = await leadHubRequest(env, `/profiles/email-address/${encodeURIComponent(operation.normalizedEmail)}`, { allow404: true });
      safety = await subscriptionRead(env, operation.normalizedEmail);
    } catch (error) {
      // A malformed individual identity is isolated; an outage/auth/rate
      // failure retries the READ with backoff and never mass-quarantines data.
      if (![400, 422].includes(error.upstreamStatus)) {
        if (!(error.upstreamStatus >= 500) && !["TimeoutError", "AbortError"].includes(error.name)) throw error;
        // Distinguish a bad individual profile read from a provider outage.
        // If even the independent safety endpoint fails, retry the batch.
        safety = await subscriptionRead(env, operation.normalizedEmail);
        const previous = await getJson(storage, `${SYNC_PREFIX}/reconciliation/${lock.owner}/${operation.contactId}.json`);
        readFailure = { code: error.code || error.name, attempts: (previous?.result?.readFailure?.attempts || 0) + 1 };
      }
      profile = { status: error.upstreamStatus, payload: null };
      readError = readFailure ? "RECOVERY_PROFILE_READ_REPEATED_FAILURE" : "RECOVERY_PROFILE_READ_REJECTED";
    }
    const safetyUnchanged = Boolean(operation.beforeSafety) && JSON.stringify(operation.beforeSafety) === JSON.stringify(safety);
    const credentials = profile.payload?.credentials;
    item.identityBinding ||= operation.identityBinding || tracked?.identityBinding;
    const identityMatches = profile.status === 200 && profileIdentityMatches(profile.payload, item);
    const namesMatch = identityMatches && (Boolean(item.identityBinding) || ((!item.firstName || credentials.first_name === item.firstName)
      && (!item.lastName || credentials.last_name === item.lastName)));
    const tags = Array.isArray(profile.payload?.tags) ? profile.payload.tags.filter(tag => tag.name === TAG_NAME) : [];
    const expectedBusiness = operation.businessFlags || item.businessFlags || tracked?.businessFlags;
    const tagMatches = tags.length === 1 && clean(tags[0].data?.vistos_contact_id) === item.contactId
      && tags[0].data?.source === "Vistos Contact" && tags[0].data?.newsletter_permission === "UNKNOWN"
      && Number(tags[0].data?.data_only) === (operation.desired === "active" ? 1 : 0)
      && Number(tags[0].data?.targeting_enabled) === (operation.desired === "active" ? 1 : 0)
      && (!expectedBusiness || Object.entries(expectedBusiness).every(([key, value]) =>
        tags[0].data?.[key] === (operation.desired === "active" ? value : "NO")));
    const allowedFields = new Set(["credentials", "tags", "first_name", "last_name", "user_id", "email_address", "profile", "data"]);
    const result = { profileHttpStatus: profile.status, identityMatches, namesMatch, tagMatches, alreadyCommitted,
      readFailure,
      safetyUnchanged, integrationTagCount: tags.length,
      knownRootFields: Object.keys(profile.payload || {}).filter(key => allowedFields.has(key)),
      knownCredentialFields: Object.keys(credentials || {}).filter(key => allowedFields.has(key)),
      profileAccepted: operation.status === "PROFILE_ACCEPTED", tagAccepted: operation.status === "TAG_ACCEPTED",
      readbackConfirmed: operation.status === "READBACK_CONFIRMED" };
    // Legacy WRITE_INTENT does not prove dispatch or acceptance. Never replay
    // it. For a terminated writer, a still-unowned tag-only identity with no
    // integration tag and unchanged safety can be isolated permanently as SKIP.
    // This is not a successful operation or permission to mutate that profile.
    result.quarantinable = operation.status === "WRITE_INTENT"
      && identityMatches && namesMatch && safetyUnchanged && !tagMatches;
    // The provider may have applied a tag before the writer could persist its
    // acknowledgement. A terminated intent is settled only by exact live
    // identity, tag and unchanged subscription/suppression readback.
    result.unacknowledgedTagConfirmed = operation.status === "WRITE_INTENT"
      && identityMatches && namesMatch && safetyUnchanged && tagMatches;
    // An acknowledged tag with a different live result must never be replayed.
    result.acceptedTagMismatch = ["TAG_ACCEPTED", "READBACK_CONFIRMED"].includes(operation.status)
      && identityMatches && namesMatch && safetyUnchanged && !tagMatches;
    const confirmed = identityMatches && namesMatch && safetyUnchanged
      && (tagMatches || (result.profileAccepted && tags.length === 0));
    result.quarantineReason = readError || (!pendingItem && !alreadyCommitted && !state.reconciledOperations?.[object.key]
      ? "RECOVERY_INTENT_MISSING" : !identityMatches ? "RECOVERY_IDENTITY_MISMATCH"
      : !namesMatch ? "RECOVERY_NAMES_MISMATCH" : !safetyUnchanged ? "RECOVERY_CONSENT_CHANGED"
      : result.acceptedTagMismatch ? "ACCEPTED_TAG_OUTCOME_UNVERIFIED"
      : !confirmed ? "UNACKNOWLEDGED_TAG_INTENT" : null);
    result.quarantinable = Boolean(result.quarantineReason);
    await putJson(storage, `${SYNC_PREFIX}/reconciliation/${lock.owner}/${operation.contactId}.json`, {
      checkedAt: new Date().toISOString(), operation, expected: item, profile: profile.payload, safety, result
    });
    checks.push(result);
    verified.push({ operationKey: object.key, operation, item, result, safety, alreadyCommitted });
  }
  const rechecked = await storage.list({ prefix: `${SYNC_PREFIX}/operations/${lock.owner}/`, limit: 100 });
  if (rechecked.truncated || rechecked.objects.length !== journalVersions.size
    || rechecked.objects.some(object => !journalVersions.has(object.key))) {
    throw syncError("writer_reconciliation_changed", "Deník se během obnovy změnil.");
  }
  for (const [key, version] of journalVersions) if (JSON.stringify(await getJson(storage, key)) !== version) {
    throw syncError("writer_reconciliation_changed", "Operace se během obnovy změnila.");
  }
  if (verified.some(entry => entry.result.readFailure?.attempts < 3)) {
    throw syncError("recovery_profile_read_retry", "Ověření jednotlivého kontaktu bude opakováno.", 503);
  }
  const committed = await committedBatchReceipt(storage, state, lock, verified, listed.objects.length);
  if (committed) {
    await putJson(storage, `${SYNC_PREFIX}/reconciliation/${lock.owner}/settled.json`, {
      settledAt: new Date().toISOString(), reason: "COMMITTED_BATCH_RECOVERED",
      profilesConfirmed: verified.length, profileWrites: 0, ledgerWrites: 0,
      safetyUnchanged: true, checkpointChanged: false, committedRunFinishedAt: committed.finishedAt
    });
    return { mode: "execute-import", status: "COMMITTED_BATCH_RECOVERED", checks,
      profilesConfirmed: verified.length, profileWrites: 0, ledgerWrites: 0,
      lockReleased: true, checkpointChanged: false, sendAllowed: false };
  }
  if (verified.length + noWriteJournals !== listed.objects.length) {
    throw syncError("writer_journal_invalid", "Deník nelze jednoznačně přiřadit ke kontaktům.");
  }
  {
    state.reconciledOperations ||= {};
    let ledgerChanged = false;
    for (const entry of verified) {
      // The operation was committed before the interrupted batch ended. Its
      // live safety/identity/tag readback is still mandatory, but it must not
      // increment counters, recreate a queue item or rewrite a tracked profile.
      if (entry.alreadyCommitted && !entry.result.quarantinable) continue;
      if (state.reconciledOperations[entry.operationKey]) continue;
      ledgerChanged = true;
      const { item, operation, result, safety } = entry;
      if (result.quarantinable || result.acceptedTagMismatch) {
        const reason = result.quarantineReason;
        state.quarantinedIdentities ||= {};
        state.quarantinedIdentities[item.contactId] = { email: item.normalizedEmail,
          reason, journalKey: entry.operationKey,
          quarantinedAt: new Date().toISOString(), operationOutcome: "UNVERIFIED" };
        state.pending = state.pending.filter(pending => pending.contactId !== item.contactId && pending.normalizedEmail !== item.normalizedEmail);
        state.manifestIdentityChecks ||= {};
        state.manifestIdentityChecks[item.contactId] = { ...state.manifestIdentityChecks[item.contactId],
          email: item.normalizedEmail, action: "SKIP", reason };
        if (item.historical && state.historicalImport) state.historicalImport.skipped++;
        state.reconciledOperations[entry.operationKey] = { quarantined: true, confirmedAt: new Date().toISOString() };
        continue;
      }
      const action = operation.action || (item.manifestAction === "CREATE" && !state.profiles?.[item.contactId]?.synced ? "created" : "updated");
      if (!["created", "updated", "deactivated", "no_change"].includes(action)) throw syncError("writer_action_unverified", "Neznámý typ již provedené operace.");
      state.profiles ||= {}; state.totals ||= {};
      state.profiles[item.contactId] = { ...state.profiles[item.contactId], synced: true, active: result.tagMatches && operation.desired === "active",
        email: item.normalizedEmail, rowHash: item.rowHash, sourceModified: item.sourceModified,
        businessFlags: operation.businessFlags || item.businessFlags || null,
        identityBinding: item.identityBinding || null,
        ...safety, lastSyncedAt: new Date().toISOString() };
      state.totals[action] = (state.totals[action] || 0) + 1;
      if (item.historical && state.historicalImport) {
        state.historicalImport[action] = (state.historicalImport[action] || 0) + 1;
        if (result.tagMatches) state.historicalImport.readbackConfirmed += 1;
      }
      if (result.tagMatches) state.pending = state.pending.filter(pending => pending.contactId !== item.contactId);
      else {
        const pending = state.pending.find(pending => pending.contactId === item.contactId);
        pending.manifestAction = "UPDATE";
        pending.profileAlreadyCreated = true;
      }
      state.reconciledOperations[entry.operationKey] = { confirmedAt: new Date().toISOString(), profileOnly: !result.tagMatches };
    }
    // One state commit makes retrying adoption idempotent. Accepted profile-only
    // work stays queued for fresh source validation and the missing tag only.
    if (state.historicalImport) state.historicalImport.remaining = state.pending.filter(item => item.historical).length;
    if (ledgerChanged) await putJson(storage, SYNC_STATE_KEY, state);
    await putJson(storage, `${SYNC_PREFIX}/reconciliation/${lock.owner}/settled.json`, {
      settledAt: new Date().toISOString(), profilesConfirmed: verified.filter(entry => !entry.result.quarantinable && !entry.result.acceptedTagMismatch).length,
      profilesQuarantined: verified.filter(entry => entry.result.quarantinable || entry.result.acceptedTagMismatch).length,
      profileOnly: verified.filter(entry => !entry.result.quarantinable && !entry.result.acceptedTagMismatch && !entry.result.tagMatches).length,
      profileWrites: 0, safetyUnchanged: verified.every(entry => entry.result.safetyUnchanged),
      batchId: lock.owner, retryCount: lock.retryCount
    });
    return { mode: "execute-import", status: verified.some(entry => entry.result.quarantinable || entry.result.acceptedTagMismatch) ? "AMBIGUOUS_INTENT_SKIPPED" : "READBACK_ADOPTED", checks,
      profilesConfirmed: verified.filter(entry => !entry.result.quarantinable && !entry.result.acceptedTagMismatch).length,
      profilesQuarantined: verified.filter(entry => entry.result.quarantinable || entry.result.acceptedTagMismatch).length,
      profileWrites: 0, lockReleased: true, checkpointChanged: false, sendAllowed: false };
  }
}

function sourceValues(row, columns) {
  return JSON.stringify(columns.map(field => {
    // Production READ evidence: GetPage returns the company caption in
    // Parent_FK and its ID in Parent_FK_RecordId; GetById returns that same ID
    // directly in Parent_FK (and the caption in Parent_FK_Caption).
    if (field === "Parent_FK") {
      const id = row?.Parent_FK_RecordId ?? row?.Parent_FK;
      if (/^[0-9]+$/.test(clean(id))) return [field, { recordId: clean(id) }];
    }
    return [field, row?.[field] ?? null];
  }));
}

function recordRetryReady(retry, item) {
  const nextAttempt = Date.parse(retry?.nextAttemptAt);
  return !retry || retry.rowHash !== item.rowHash || retry.email !== item.normalizedEmail
    || (!retry.quarantined && (!Number.isFinite(nextAttempt) || nextAttempt <= Date.now()));
}

function canRetryRecord(error) {
  if ([401, 403, 429].includes(error.upstreamStatus)) return false;
  return ["contact_changed_before_write", "contact_current_identity_unverified", "vistos_api_execute_failed",
    "vistos_api_timeout", "vistos_api_invalid_json", "leadhub_api_request_failed"].includes(error.code)
    || ["TimeoutError", "AbortError"].includes(error.name);
}

async function commitSourceVersion(storage, state, snapshot, dnsState, owner) {
  const prefix = `${SYNC_PREFIX}/versions/${owner}`;
  // Immutable objects first; one small, strongly consistent R2 pointer last.
  await putJson(storage, `${prefix}/snapshot.json`, snapshot);
  await putJson(storage, `${prefix}/dns.json`, dnsState);
  state.snapshotKey = `${prefix}/snapshot.json`; state.dnsKey = `${prefix}/dns.json`;
  await putJson(storage, SYNC_STATE_KEY, state);
}

// New delta identities need the same complete email AND user-id collision
// check as the historical manifest. Waiting export jobs survive invocations;
// they never grant profile/subscription write permission by themselves.
async function retryIdentityExport(storage, state, reason) {
  const attempts = (state.identityExportRetry?.attempts || 0) + 1;
  state.identityExportRetry = { attempts, reason, jobId: state.identityExport?.jobId || null,
    at: new Date().toISOString(), nextAttemptAt: new Date(Date.now() + Math.min(900000, 60000 * 2 ** Math.min(attempts - 1, 4))).toISOString() };
  // Export jobs are READ-only. Replacing a dead job cannot create a profile;
  // the complete pending identity set and collision checks remain mandatory.
  state.identityExport = null;
  await putJson(storage, SYNC_STATE_KEY, state);
  return [];
}

async function refreshDeltaIdentities(env, state, selectedById) {
  const storage = bucket(env);
  const pendingIds = Object.keys(state.identityPending || {});
  if (!pendingIds.length) return [];
  if (state.identityExport && (!validDate(state.identityExport.requestedAt)
    || Date.now() - Date.parse(state.identityExport.requestedAt) >= 15 * 60000)) {
    return retryIdentityExport(storage, state, "identity_export_timeout");
  }
  if (!state.identityExport) {
    if (Date.parse(state.identityExportRetry?.nextAttemptAt) > Date.now()) return [];
    await assertLeadHubWorkspace(env);
    const accepted = await leadHubRequest(env, "/segments/query/profiles", {
      method: "POST", body: { segments: [{ targetingBlocks: [] }] }
    });
    if (accepted.status !== 202 || !clean(accepted.payload?.job_id)) {
      throw syncError("delta_identity_export_not_accepted", "Úplný export pro nové identity nebyl potvrzen.");
    }
    state.identityExport = { jobId: accepted.payload.job_id, requestedAt: new Date().toISOString(),
      contactIds: pendingIds, status: "WAITING" };
    await putJson(storage, SYNC_STATE_KEY, state);
    return [];
  }
  const jobId = state.identityExport.jobId;
  const job = await leadHubRequest(env, `/jobs/${encodeURIComponent(jobId)}`, { allow404: true });
  if (job.status === 404 || job.payload?.job_id !== jobId || job.payload?.errors?.length
    || !["waiting", "processing", "done"].includes(job.payload?.state)) {
    return retryIdentityExport(storage, state, "identity_export_failed");
  }
  if (job.payload.state !== "done") return [];
  const config = leadHubConfig(env);
  const response = await fetch(`${config.baseUrl}/jobs/${encodeURIComponent(jobId)}/result`, {
    headers: { Authorization: config.token }, signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw syncError("delta_identity_export_download_failed", "Úplný export identit nelze načíst.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes[0] !== 31 || bytes[1] !== 139) throw syncError("delta_identity_export_format_unverified", "Export identit nemá potvrzený gzip formát.");
  const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  let profiles;
  try { profiles = text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  catch { throw syncError("delta_identity_export_parse_failed", "Export identit obsahuje nevalidní JSONL."); }
  const ids = state.identityExport.contactIds;
  const selected = ids.map(id => selectedById.get(id)).filter(Boolean);
  const manifest = buildLeadHubImportManifest(selected, profiles, {
    workspaceId: "8d8bf07372ad4244877308cbd94c8e78", sourceRunId: state.baselineRunId,
    sourceCount: selected.length, exportCount: profiles.length, exportState: "done",
    exportJobId: jobId, allProfiles: true
  });
  if (manifest.status !== "PLANNED") throw syncError("delta_identity_manifest_blocked", "Nové identity neprošly kontrolou úplného exportu.");
  const prefix = `${SYNC_PREFIX}/identity-exports/${encodeURIComponent(jobId)}`;
  await putJson(storage, `${prefix}/profiles.json`, profiles);
  await putJson(storage, `${prefix}/manifest.json`, manifest);
  state.manifestIdentityChecks ||= {};
  for (const item of manifest.items) state.manifestIdentityChecks[item.contactId] = {
    action: item.action, email: item.normalizedEmail, reason: item.reason, exportJobId: jobId,
    identityBinding: item.identityBinding || null
  };
  for (const id of ids) delete state.identityPending[id];
  state.lastIdentityExport = { jobId, completedAt: new Date().toISOString(), profiles: profiles.length,
    counts: manifest.counts, manifestKey: `${prefix}/manifest.json` };
  state.identityExport = null;
  state.identityExportRetry = null;
  await putJson(storage, SYNC_STATE_KEY, state);
  return ids;
}

const FAIR_QUEUE_CYCLE = ["delta", "historical", "business", "historical"];

function pendingClass(item, profiles = {}) {
  if (item.desired === "inactive") return "urgent";
  if (item.desired === "skip") return "skip";
  const tracked = profiles[item.contactId];
  if (!tracked?.synced) return item.historical ? "historical" : "delta";
  return tracked.rowHash !== item.rowHash || tracked.email !== item.normalizedEmail ? "delta" : "business";
}

function prioritizePending(items, profiles = {}, cursor = 0, historicalCursor = 0) {
  const queues = { urgent: [], delta: [], historical: [], business: [], skip: [] };
  for (const item of items) queues[pendingClass(item, profiles)].push(item);
  const positions = { delta: 0, historical: 0, business: 0 };
  const history = [queues.historical.filter(item => item.historicalKind !== "link"),
    queues.historical.filter(item => item.historicalKind === "link")];
  const historyPositions = [0, 0];
  const result = queues.urgent.map(item => ({ ...item, queueClass: "urgent", queueCursorAfter: cursor, historicalCursorAfter: historicalCursor }));
  let left = queues.delta.length + queues.historical.length + queues.business.length;
  while (left) {
    const kind = FAIR_QUEUE_CYCLE[cursor % FAIR_QUEUE_CYCLE.length];
    cursor = (cursor + 1) % FAIR_QUEUE_CYCLE.length;
    let item;
    if (kind === "historical") {
      for (let attempt = 0; attempt < 2 && !item; attempt++) {
        const lane = historicalCursor % 2; historicalCursor = (historicalCursor + 1) % 2;
        item = history[lane][historyPositions[lane]];
        if (item) historyPositions[lane]++;
      }
    } else item = queues[kind][positions[kind]];
    if (!item) continue;
    positions[kind]++; left--;
    result.push({ ...item, queueClass: kind, queueCursorAfter: cursor, historicalCursorAfter: historicalCursor });
  }
  return [...result, ...queues.skip.map(item => ({ ...item, queueClass: "skip", queueCursorAfter: cursor, historicalCursorAfter: historicalCursor }))];
}

function queueStats(items, profiles, now = Date.now()) {
  const result = Object.fromEntries(["urgent", "delta", "historical", "business", "skip"].map(kind =>
    [kind, { pending: 0, oldestObservedAt: null, oldestObservedAgeSeconds: null, exactEnqueueTimeUnknown: 0 }]));
  for (const item of items) {
    const entry = result[pendingClass(item, profiles)]; entry.pending++;
    if (item.enqueuedAtEvidence !== "ENQUEUED") entry.exactEnqueueTimeUnknown++;
    if (item.enqueuedAt && (!entry.oldestObservedAt || item.enqueuedAt < entry.oldestObservedAt)) entry.oldestObservedAt = item.enqueuedAt;
  }
  for (const entry of Object.values(result)) if (entry.oldestObservedAt) entry.oldestObservedAgeSeconds = Math.max(0, Math.floor((now - Date.parse(entry.oldestObservedAt)) / 1000));
  return result;
}

function refreshPendingIntent(item, selected, row, tracked) {
  if (item.desired !== "active") return item;
  if (!selected || selected.normalizedEmail !== item.normalizedEmail) {
    return { ...item, desired: tracked?.synced && tracked.active ? "inactive" : "skip",
      normalizedEmail: tracked?.synced ? tracked.email : item.normalizedEmail, reason: "SOURCE_CHANGED_OR_FILTERED" };
  }
  const current = { ...item, ...selected, rowHash: fingerprint(row), sourceModified: clean(row.Modified) };
  if (tracked?.synced && tracked.active && tracked.email === current.normalizedEmail
    && tracked.rowHash === current.rowHash && JSON.stringify(tracked.businessFlags) === JSON.stringify(current.businessFlags)) return null;
  return current;
}

function classifyHistoricalOrigins(state, originalItems) {
  const ids = new Set(originalItems.map(item => clean(item.contactId)));
  state.historicalContactIds = [...ids];
  for (const item of state.pending || []) {
    if (ids.has(item.contactId) && !state.profiles?.[item.contactId]?.synced) item.historical = true;
  }
  if (state.historicalImport) {
    state.historicalImport.initialPlanned ||= state.historicalImport.planned;
    const counts = { CREATE: 0, UPDATE: 0, NO_CHANGE: 0, SKIP: 0 };
    for (const id of ids) counts[state.manifestIdentityChecks?.[id]?.action || "SKIP"]++;
    state.historicalImport.planned = counts;
    state.historicalImport.processedUniqueProfiles = [...ids].filter(id => state.profiles?.[id]?.synced).length;
  }
  return ids;
}

async function runProfileSyncUnlocked(env, options, writer, initialState) {
  // Include import-state/ledger reads performed by the outer coordinator.
  const runStartedAt = writer.startedAt;
  const metrics = { calls: {}, phases: {}, rateLimits: 0 };
  const originalStorage = bucket(env);
  env = { ...env, syncMetrics: metrics, R2_ARCHIVE: new Proxy(originalStorage, { get(target, key) {
    if (key === "syncMetrics") return metrics;
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } }) };
  let phaseStarted = Date.now();
  const phase = name => { metrics.phases[name] = Date.now() - phaseStarted; phaseStarted = Date.now(); };
  const storage = bucket(env);
  env.syncWriter = writer;
  env.syncApiLimiter = createApiLimiter(storage, await getJson(storage, RATE_STATE_KEY) || {});
  const scheduledAt = (validDate(options.scheduledAt) || new Date()).toISOString();
  let state = initialState || await getJson(storage, SYNC_STATE_KEY);
  if (!state) return initializeState(env, scheduledAt);
  const concurrency = profileConcurrency(state);
  if (state.safetyIncident) throw syncError("safety_incident_unresolved", "Nevyřešený bezpečnostní incident blokuje další zápisy.");
  if (!validDate(state.checkpoint)) {
    const error = new Error("Neplatný checkpoint synchronizace.");
    error.code = "vistos_leadhub_checkpoint_invalid";
    error.status = 409;
    throw error;
  }
  if (new Date(scheduledAt) <= new Date(state.checkpoint)) {
    return { syncStatus: state.status, status: "stale_schedule_skipped", checkpoint: state.checkpoint, messagesSent: 0 };
  }
  const [snapshot, dnsState] = await Promise.all([
    getJson(storage, state.snapshotKey || SYNC_SNAPSHOT_KEY),
    getJson(storage, state.dnsKey || SYNC_DNS_KEY)
  ]);
  if (!snapshot || !dnsState) {
    const error = new Error("Synchronizační Contact snapshot nebo DNS stav chybí.");
    error.status = 409;
    error.code = "vistos_leadhub_sync_state_incomplete";
    throw error;
  }

  const oldRowsById = new Map(snapshot.rows.map((row) => [clean(row?.Id), row]));
  phase("snapshotLoad");
  let historicalIds = new Set(state.historicalContactIds || []);
  if (state.historicalImport && !historicalIds.size) {
    const prepared = await getJson(storage, IMPORT_STATE_KEY);
    const original = prepared?.id === state.historicalImport.id && await getJson(storage, prepared.manifestKey);
    if (!Array.isArray(original?.items)) throw syncError("historical_origin_missing", "Chybí původní manifest pro odlišení historie a delty.");
    historicalIds = classifyHistoricalOrigins(state, original.items);
  }
  if (!state.modifiedFilterVerification || Date.now() - Date.parse(state.modifiedFilterVerification.testedAt) > 86400000) {
    state.modifiedFilterVerification = await verifyModifiedPositiveControl(env, snapshot);
  }
  const delta = await loadContactDelta(env, state.checkpoint, scheduledAt, contactReadColumns(snapshot));
  phase("vistosDeltaAndPositiveControl");
  const changedIds = new Set();
  const impactedEmails = new Set();
  for (const row of delta.rows) {
    const id = clean(row?.Id);
    if (!id) continue;
    const previous = oldRowsById.get(id);
    if (fingerprint(previous || null) === fingerprint(row)) continue;
    const previousEmail = normalizeContactEmail(previous?.Email1);
    const nextEmail = normalizeContactEmail(row?.Email1);
    if (previousEmail) impactedEmails.add(previousEmail);
    if (nextEmail) impactedEmails.add(nextEmail);
    oldRowsById.set(id, row);
    changedIds.add(id);
  }
  snapshot.rows = [...oldRowsById.values()];
  snapshot.updatedAt = scheduledAt;

  const requiredDomains = new Set(dnsState.domains || []);
  for (const row of delta.rows) {
    const email = normalizeContactEmail(row?.Email1);
    const domain = email.includes("@") ? email.split("@")[1] : "";
    if (!domain || requiredDomains.has(domain)) continue;
    const result = await dnsMailRouteStatus(domain);
    dnsState.results[domain] = { status: result.status, checkedAt: scheduledAt };
    requiredDomains.add(domain);
  }
  dnsState.domains = [...requiredDomains].sort();
  dnsState.nextDomainStart = dnsState.domains.length;
  dnsState.updatedAt = scheduledAt;
  phase("deltaMergeAndDns");
  const domainStatuses = Object.fromEntries(Object.entries(dnsState.results || {}).map(([domain, value]) => [domain, value]));
  const cleanup = buildLeadHubDataOnlySelection(snapshot.rows, snapshot.schemaMetadata, { domainStatuses });
  phase("cleanupSelection");
  const businessEvidence = await getJson(storage, BUSINESS_CURRENT_KEY);
  if (businessEvidence) for (const result of Object.values(businessEvidence.results || {})) {
    if (result.status === "VERIFIED") { result.directIds = new Set(result.directIds); result.companyIds = new Set(result.companyIds); }
  }
  const selectedById = new Map((cleanup.dataOnly || []).map((item) => {
    const id = clean(item.contactId);
    const business = businessFlagsForProfile(oldRowsById.get(id), businessEvidence,
      state.profiles?.[id], item.normalizedEmail);
    return [id, { ...item, firstName: csvFirstName(item.firstName),
      businessFlags: business.flags, businessDeferred: business.deferred }];
  }));
  for (const [id, profile] of Object.entries(state.profiles || {})) {
    const selected = selectedById.get(id);
    if (businessEvidence && profile.synced && profile.active && selected && profile.email === selected.normalizedEmail
      && JSON.stringify(profile.businessFlags) !== JSON.stringify(selected.businessFlags)) changedIds.add(id);
  }
  const pendingById = new Map((state.pending || []).map((item) => [clean(item.contactId), item]));
  const previousQueueTimes = new Map((state.pending || []).map(item => [item.contactId, {
    enqueuedAt: item.enqueuedAt || runStartedAt,
    enqueuedAtEvidence: item.enqueuedAtEvidence || "FIRST_OBSERVED"
  }]));
  state.identityPending ||= {};
  if (state.historicalImport && !state.unownedIdentityRecheckRequestedAt) {
    for (const [id, checked] of Object.entries(state.manifestIdentityChecks || {})) {
      if (checked.reason === "EMAIL_MATCH_WITHOUT_OWNED_USER_ID" && !state.profiles?.[id]?.synced) state.identityPending[id] = true;
    }
    state.unownedIdentityRecheckRequestedAt = new Date().toISOString();
  }
  for (const id of changedIds) {
    const selected = selectedById.get(id), checked = state.manifestIdentityChecks?.[id];
    if (selected && state.historicalImport && !state.profiles?.[id]?.synced
      && (!checked || checked.email !== selected.normalizedEmail)) state.identityPending[id] = true;
  }
  for (const id of await refreshDeltaIdentities(env, state, selectedById)) changedIds.add(id);
  for (const [id, quarantined] of Object.entries(state.quarantinedIdentities || {})) {
    state.manifestIdentityChecks ||= {};
    state.manifestIdentityChecks[id] = { ...state.manifestIdentityChecks[id],
      email: state.manifestIdentityChecks[id]?.email || quarantined.email,
      action: "SKIP", reason: quarantined.reason };
  }
  if (state.historicalImport) classifyHistoricalOrigins(state, [...historicalIds].map(contactId => ({ contactId })));

  // Rebuild ALL intents, including business refreshes queued by an older
  // capture. Stale flags must never overwrite a more recent committed state.
  let coalescedPending = 0;
  for (const [id, pendingItem] of pendingById) {
    const current = refreshPendingIntent(pendingItem, selectedById.get(id), oldRowsById.get(id), state.profiles?.[id]);
    if (current) pendingById.set(id, current);
    else { pendingById.delete(id); coalescedPending++; }
  }

  for (const id of changedIds) {
    const row = oldRowsById.get(id);
    const email = normalizeContactEmail(row?.Email1);
    const selected = selectedById.get(id);
    const previousProfile = state.profiles?.[id];
    if (previousProfile?.synced && previousProfile.email !== email) {
      pendingById.set(id, { contactId: id, normalizedEmail: previousProfile.email, desired: "inactive",
        reason: "EMAIL_CHANGED_IDENTITY_NOT_MERGED", sourceModified: clean(row.Modified), rowHash: fingerprint(row) });
      continue;
    }
    if (pendingById.get(id)?.historical) continue;
    if (selected && state.historicalImport && !previousProfile?.synced) {
      const checked = state.manifestIdentityChecks?.[id];
      if (!checked || checked.action === "SKIP" || checked.email !== email) {
        pendingById.set(id, { contactId: id, normalizedEmail: email, desired: "skip",
          historical: historicalIds.has(id),
          reason: checked?.reason || "TARGET_IDENTITY_EXPORT_REQUIRED" });
        continue;
      }
    }
    if (selected) {
      pendingById.set(id, { ...selected, desired: "active", sourceModified: clean(row?.Modified), rowHash: fingerprint(row),
        historical: historicalIds.has(id) && !previousProfile?.synced });
    } else if (previousProfile?.synced) {
      pendingById.set(id, {
        contactId: id,
        normalizedEmail: previousProfile.email,
        communicationStatus: "UNKNOWN",
        desired: "inactive",
        reason: exclusionReasons(cleanup, id, email).join(",") || "FILTERED_OUT",
        sourceModified: clean(row?.Modified),
        rowHash: fingerprint(row)
      });
    }
  }
  for (const [id, profile] of Object.entries(state.profiles || {})) {
    if (!profile?.synced || !impactedEmails.has(clean(profile.email))) continue;
    if (changedIds.has(id)) continue;
    const selected = selectedById.get(id);
    if (!selected && profile.active) {
      pendingById.set(id, {
        contactId: id,
        normalizedEmail: profile.email,
        communicationStatus: "UNKNOWN",
        desired: "inactive",
        reason: "DUPLICATE_OR_CONFLICT_EMAIL",
        rowHash: profile.rowHash || ""
      });
    }
  }

  for (const item of pendingById.values()) Object.assign(item, previousQueueTimes.get(item.contactId)
    || { enqueuedAt: runStartedAt, enqueuedAtEvidence: "ENQUEUED" });
  const quarantinedEmails = new Set(Object.values(state.quarantinedIdentities || {}).map(item => item.email));
  for (const [id, item] of pendingById) {
    if (state.quarantinedIdentities?.[id] || quarantinedEmails.has(item.normalizedEmail)) pendingById.delete(id);
  }
  for (const item of pendingById.values()) if (item.historical && !state.profiles?.[item.contactId]?.synced) {
    item.historicalKind = state.manifestIdentityChecks?.[item.contactId]?.action === "CREATE" ? "create" : "link";
  }
  // A rejected source version stays excluded across restarts and business
  // refreshes. A changed source may be read again; existing profiles and
  // urgent exclusions must never disappear behind this no-write SKIP.
  applyProfileReadRejections(pendingById, state);
  const pending = prioritizePending([...pendingById.values()], state.profiles, state.queueCursor || 0, state.historicalQueueCursor || 0);
  // CSV honorific cleanup must survive subsequent tag/delta updates. Persist
  // the normalized intent before WRITE_INTENT so recovery reads the same names.
  for (const item of pending) if (state.profiles?.[item.contactId]?.csvBatchId) item.firstName = csvFirstName(item.firstName);
  phase("businessIdentityAndQueue");
  const batchLimit = Math.min(Number(options.batchLimit) || PROFILE_BATCH_LIMIT, PROFILE_BATCH_LIMIT);
  const reserved = (state.csvBatch?.items || []).filter(item => !["SKIP", "ADOPTED"].includes(item.status));
  const reservedIds = new Set(reserved.map(item => item.contactId));
  const reservedEmails = new Set(reserved.map(item => item.normalizedEmail));
  const current = pending.filter(item => !item.businessDeferred
    && !reservedIds.has(item.contactId) && !reservedEmails.has(item.normalizedEmail)
    && recordRetryReady(state.recordRetries?.[item.contactId], item)).slice(0, batchLimit);
  const run = { created: 0, updated: 0, deactivated: 0, no_change: 0, skipped: 0, failed: 0, retryCount: 0, failureReasons: [], readbackConfirmed: 0,
    newlyCompletedProfiles: 0, newlyCreatedProfiles: 0, newlyLinkedProfiles: 0, repeatedUpdates: 0,
    restoredSubscriptions: 0, messagesSent: 0 };
  state.profiles ||= {};
  const sourceSession = delta.session;
  const columns = contactReadColumns(snapshot);
  // Persist the reconciled source and queue before any provider write.
  state.pending = pending;
  state.checkpoint = scheduledAt;
  state.capturedCheckpoint = scheduledAt;
  if (delta.rows.length || !state.snapshotKey || !state.dnsKey) await commitSourceVersion(storage, state, snapshot, dnsState, writer.owner);
  else await putJson(storage, SYNC_STATE_KEY, state);
  phase("prepareAndPersist");
  const preparationElapsedMs = Date.now() - Date.parse(runStartedAt);
  console.log("vistos_leadhub_profile_sync.prepared", { version: "whole-request-budget-v1",
    elapsedMs: preparationElapsedMs, budgetMs: PROFILE_PREPARATION_BUDGET_MS, phases: metrics.phases });
  if (preparationElapsedMs >= PROFILE_PREPARATION_BUDGET_MS) {
    await env.syncApiLimiter.persist();
    return { syncStatus: "PENDING", status: "SOURCE_PREPARED", checkpoint: state.checkpoint,
      pending: state.pending.length, sourceRows: delta.rows.length, metrics,
      profileWrites: 0, readbackConfirmed: 0, messagesSent: 0, sendAllowed: false };
  }
  const commit = serialExecutor();
  const readbackCompleted = new Set();
  const releaseCommittedOperations = () => {
    for (const id of readbackCompleted) writer.unsettled.delete(id);
    writer.sideEffectsStarted = writer.unsettled.size > 0;
  };
  let dispatchedCursor = state.queueCursor || 0;
  try {
  await processBoundedProfiles(current, {
    concurrency, budgetMs: PROFILE_DISPATCH_BUDGET_MS,
    onDispatch: item => { dispatchedCursor = item.queueCursorAfter; state.historicalQueueCursor = item.historicalCursorAfter; },
    onFailure: error => {
      writer.halted = true;
      if (error.code === "leadhub_subscription_or_suppression_changed") state.safetyIncident = { code: error.code, at: new Date().toISOString() };
    }
  }, async item => {
    try {
    const wasSynced = Boolean(state.profiles?.[item.contactId]?.synced);
    item.identityBinding ||= state.profiles?.[item.contactId]?.identityBinding || state.manifestIdentityChecks?.[item.contactId]?.identityBinding;
    const operationStartedAt = new Date().toISOString();
    const timings = { startedAt: operationStartedAt, stages: [] };
    const operationKey = `${SYNC_PREFIX}/operations/${writer.owner}/${encodeURIComponent(item.contactId)}.json`;
    if (item.desired === "active") {
      const latest = await measured(env, "vistosCurrentContact", () => getVistosById(env, sourceSession, "Contact", item.contactId, columns));
      if (clean(latest.row?.Id) !== item.contactId) throw syncError("contact_current_identity_unverified", "Aktuální Contact detail nepotvrdil požadované ID.");
      if (sourceValues(latest.row, columns) !== sourceValues(oldRowsById.get(item.contactId), columns)) {
        const previous = oldRowsById.get(item.contactId);
        const differences = columns.filter(field => sourceValues(latest.row, [field]) !== sourceValues(previous, [field]))
          .map(field => ({ field, snapshotType: typeof previous?.[field], detailType: typeof latest.row?.[field],
            snapshotMissing: previous?.[field] == null, detailMissing: latest.row?.[field] == null,
            trimmedStringsEqual: clean(previous?.[field]) === clean(latest.row?.[field]),
            snapshotRecordIdPresent: previous?.[`${field}_RecordId`] != null,
            detailRecordIdPresent: latest.row?.[`${field}_RecordId`] != null,
            recordIdsEqual: previous?.[`${field}_RecordId`] != null && latest.row?.[`${field}_RecordId`] != null
              && clean(previous[`${field}_RecordId`]) === clean(latest.row[`${field}_RecordId`]) }));
        await putJson(storage, `${SYNC_PREFIX}/last-source-readback-mismatch.json`, {
          checkedAt: new Date().toISOString(), differences, snapshot: previous, detail: latest.row,
          diagnostics: latest.diagnostics, contactId: item.contactId
        });
        // Keep the item queued; the next source reconciliation must re-evaluate
        // the entire email group. Never overwrite with an old snapshot.
        throw syncError("contact_changed_before_write", "Contact detail se neshoduje se snímkem; zápis nebyl proveden.");
      }
    }
    if (item.desired === "skip") {
      await putJson(storage, operationKey, { status: "SKIP", contactId: item.contactId, reason: item.reason, finishedAt: new Date().toISOString() });
      await commit(async () => {
      state.pending = state.pending.filter(pendingItem => pendingItem.contactId !== item.contactId);
      if (item.historical) state.historicalImport.skipped += 1;
      run.skipped += 1;
      state.queueCursor = dispatchedCursor;
      });
      return;
    }
    await putJson(storage, operationKey, {
      status: "INTENT", contactId: item.contactId, desired: item.desired,
      sourceModified: item.sourceModified || null, rowHash: item.rowHash,
      startedAt: new Date().toISOString(), writer: writer.owner
    });
    let operationAction = item.desired === "inactive" ? "deactivated" : "updated";
    let operationSafety;
    let lastAcceptedStage;
    const beforeWrite = async (safety, progress = {}) => {
      if (!progress.stage && !progress.rejected && writer.halted) throw syncError("coordinator_halted", "Koordinátor zastavil zahajování dalších zápisů.");
      if (progress.stage === "PROFILE_ACCEPTED" || progress.stage === "TAG_ACCEPTED") lastAcceptedStage = progress.stage;
      const stage = progress.rejected ? lastAcceptedStage || "REQUEST_REJECTED" : progress.stage || "WRITE_INTENT";
      timings.stages.push({ stage, elapsedMs: Date.now() - Date.parse(operationStartedAt), providerDurationMs: progress.providerDurationMs });
      operationSafety = safety;
      if (progress.action) operationAction = progress.action;
      if (!progress.rejected || lastAcceptedStage) writer.unsettled.add(item.contactId);
      else writer.unsettled.delete(item.contactId);
      writer.sideEffectsStarted = writer.unsettled.size > 0;
      await putJson(storage, operationKey, {
        status: stage, httpStatus: progress.httpStatus || null, action: operationAction,
        contactId: item.contactId, normalizedEmail: item.normalizedEmail, desired: item.desired,
        firstName: item.firstName || "", lastName: item.lastName || "",
        businessFlags: item.businessFlags || null,
        identityBinding: item.identityBinding || null, timings,
        sourceModified: item.sourceModified || null, rowHash: item.rowHash,
        beforeSafety: safety, startedAt: new Date().toISOString(), writer: writer.owner
      });
    };
    let result;
    try {
      result = item.desired === "active"
        ? await upsertActiveProfile(env, item, beforeWrite)
        : await deactivateProfile(env, item, item.reason, beforeWrite);
    } catch (error) {
      if (canIsolateProfileReadRejection(error, item, wasSynced,
        Boolean(lastAcceptedStage) || writer.unsettled.has(item.contactId))) {
        const rejected = { reason: "PROFILE_READ_REJECTED_422", email: item.normalizedEmail,
          rowHash: item.rowHash, sourceModified: item.sourceModified || null,
          checkedAt: new Date().toISOString(), upstreamStatus: 422, profileWrites: 0 };
        await putJson(storage, operationKey, { status: "SKIP", contactId: item.contactId,
          ...rejected, finishedAt: rejected.checkedAt, writer: writer.owner });
        await commit(async () => {
          state.profileReadRejections ||= {};
          state.profileReadRejections[item.contactId] = rejected;
          state.pending = state.pending.filter(pendingItem => pendingItem.contactId !== item.contactId);
          if (item.historical) state.historicalImport.skipped += 1;
          state.queueCursor = dispatchedCursor;
          run.skipped += 1;
        });
        return;
      }
      if (!["leadhub_profile_identity_conflict", "leadhub_deactivation_identity_conflict", "leadhub_invalid_source_identity", "leadhub_profile_attributes_invalid"].includes(error?.code)) throw error;
      await putJson(storage, operationKey, { status: "SKIP", contactId: item.contactId, reason: error.code, finishedAt: new Date().toISOString() });
      await commit(async () => {
      state.pending = state.pending.filter(pendingItem => pendingItem.contactId !== item.contactId);
      if (item.historical) state.historicalImport.skipped += 1;
      state.queueCursor = dispatchedCursor;
      run.skipped += 1;
      });
      return;
    }
    operationSafety ||= { subscriptions: result.subscriptions, suppressed: result.suppressed };
    await putJson(storage, operationKey, {
      status: "READBACK_CONFIRMED", contactId: item.contactId, desired: item.desired,
      normalizedEmail: item.normalizedEmail, beforeSafety: operationSafety,
      firstName: item.firstName || "", lastName: item.lastName || "",
      businessFlags: item.businessFlags || null,
      identityBinding: item.identityBinding || null,
      timings: { ...timings, completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(operationStartedAt) },
      sourceModified: item.sourceModified || null, rowHash: item.rowHash,
      finishedAt: new Date().toISOString(), writer: writer.owner, action: result.action,
      afterSafety: { subscriptions: result.subscriptions, suppressed: result.suppressed }
    });
    await commit(async () => {
    run[result.action] += 1;
    if (!wasSynced && item.desired === "active") {
      run.newlyCompletedProfiles++;
      if (item.identityBinding) run.newlyLinkedProfiles++; else run.newlyCreatedProfiles++;
    } else if (result.action === "updated") run.repeatedUpdates++;
    if (result.readback) run.readbackConfirmed += 1;
    state.profiles[item.contactId] = {
      synced: true,
      active: item.desired === "active",
      email: item.normalizedEmail,
      rowHash: item.rowHash,
      businessFlags: item.businessFlags || null,
      identityBinding: item.identityBinding || null,
      sourceModified: item.sourceModified || null,
      ...(state.profiles[item.contactId]?.csvBatchId ? { csvBatchId: state.profiles[item.contactId].csvBatchId } : {}),
      subscriptions: result.subscriptions,
      suppressed: result.suppressed,
      lastSyncedAt: new Date().toISOString(),
      firstCompletedAt: state.profiles[item.contactId]?.firstCompletedAt || (!wasSynced ? new Date().toISOString() : null)
    };
    state.pending = state.pending.filter(pendingItem => pendingItem.contactId !== item.contactId);
    if (state.recordRetries) delete state.recordRetries[item.contactId];
    state.lastConfirmedContact = { contactId: item.contactId, sourceModified: item.sourceModified || null,
      confirmedAt: new Date().toISOString() };
    if (item.historical) {
      state.historicalImport[result.action] = (state.historicalImport[result.action] || 0) + 1;
      state.historicalImport.readbackConfirmed += 1;
      state.historicalImport.lastReadbackAt = new Date().toISOString();
    }
    state.totals ||= { created: 0, updated: 0, deactivated: 0, subscriptionChanges: 0, messagesSent: 0 };
    state.totals[result.action] = (state.totals[result.action] || 0) + 1;
    state.queueCursor = dispatchedCursor;
    // The small READBACK_CONFIRMED journal is already durable. Keep the global
    // lock until one coherent ledger commit covers the drained bounded batch;
    // do not retransmit the entire 16 MB pending queue for every profile.
    readbackCompleted.add(item.contactId);
    });
    } catch (error) {
      if (writer.unsettled.has(item.contactId) || Date.now() >= writer.deadline || !canRetryRecord(error)) throw error;
      const previous = state.recordRetries?.[item.contactId];
      const attempts = (previous?.rowHash === item.rowHash ? previous.attempts : 0) + 1;
      const deterministic = [400, 422].includes(error.upstreamStatus)
        || ["contact_changed_before_write", "contact_current_identity_unverified"].includes(error.code);
      const quarantined = deterministic && attempts >= 3;
      const retry = { rowHash: item.rowHash, email: item.normalizedEmail, attempts, quarantined,
        reason: error.code || "api_timeout", upstreamStatus: error.upstreamStatus || null,
        lastFailedAt: new Date().toISOString(),
        nextAttemptAt: new Date(Date.now() + Math.min(900000, 60000 * 2 ** Math.min(attempts - 1, 4))).toISOString() };
      await putJson(storage, `${SYNC_PREFIX}/operations/${writer.owner}/${encodeURIComponent(item.contactId)}.json`, {
        status: "RETRY_SAFE", writer: writer.owner, contactId: item.contactId, ...retry, profileWrites: 0
      });
      await commit(async () => {
        state.recordRetries ||= {}; state.recordRetries[item.contactId] = retry;
        state.queueCursor = dispatchedCursor;
        run.failed++; run.retryCount += attempts;
        if (!run.failureReasons.includes(retry.reason)) run.failureReasons.push(retry.reason);
      });
    }
  });
  } catch (error) {
    // Every dispatched lane has settled here. Preserve both completed ledger
    // commits and all remaining intents; never discard the undispatched tail.
    recordThroughputControl(state, concurrency, metrics, run, Date.now() - Date.parse(runStartedAt), error);
    state.lastFailure = { batchId: writer.owner, code: error.code || error.name || "unknown", endpointFamily: error.endpointFamily || null,
      upstreamStatus: error.upstreamStatus || null, retryAfterSeconds: error.retryAfterSeconds || 0,
      at: new Date().toISOString(), metrics, ...run };
    await putJson(storage, SYNC_STATE_KEY, state);
    releaseCommittedOperations();
    await env.syncApiLimiter.persist();
    throw error;
  }
  phase("profileOperations");
  recordThroughputControl(state, concurrency, metrics, run, Date.now() - Date.parse(runStartedAt));
  if (run.readbackConfirmed > 0) {
    state.apiReadValidation = {
      profilesRead: true,
      subscriptionsRead: true,
      validatedAt: scheduledAt,
      status: "validated_by_profile_readback"
    };
  }
  const remaining = state.pending;
  state.checkpoint = scheduledAt;
  state.status = "ACTIVE";
  // checkpoint/capturedCheckpoint is an inbox cursor, committed together with
  // the durable pending queue. The destination watermark only advances when
  // that queue (and identity resolution) is fully drained without failures.
  if (!remaining.length && !Object.keys(state.identityPending || {}).length
    && !Object.keys(state.quarantinedIdentities || {}).length && !run.failed) state.appliedCheckpoint = scheduledAt;
  state.totals ||= { created: 0, updated: 0, deactivated: 0, subscriptionChanges: 0, messagesSent: 0 };
  if (state.historicalImport) {
    state.historicalImport.remaining = remaining.filter(item => item.historical).length;
    state.historicalImport.processedUniqueProfiles = [...historicalIds].filter(id => state.profiles[id]?.synced).length;
    state.historicalImport.status = state.historicalImport.remaining ? "IMPORTING" : "COMPLETED_WITH_SKIPS";
  }
  if (state.lastRun?.status === "completed") state.lastSuccessfulRun = state.lastRun;
  state.lastRun = {
    status: run.failed ? "partial" : "completed",
    batchId: writer.owner,
    writerOwner: writer.owner,
    committedContactIds: [...readbackCompleted].sort(),
    startedFrom: delta.periodFrom,
    startedAt: runStartedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - Date.parse(runStartedAt),
    pacingVersion: PACING_VERSION,
    concurrency,
    sourceThrough: scheduledAt,
    sourceRows: delta.rows.length,
    batchSize: current.length,
    changedContacts: changedIds.size,
    coalescedPending,
    pagesRead: delta.pages,
    created: run.created,
    updated: run.updated,
    deactivated: run.deactivated,
    no_change: run.no_change,
    skipped: run.skipped,
    failed: run.failed,
    retryCount: run.retryCount,
    failureReasons: run.failureReasons,
    pending: remaining.length,
    readbackConfirmed: run.readbackConfirmed,
    newlyCompletedProfiles: run.newlyCompletedProfiles,
    newlyCreatedProfiles: run.newlyCreatedProfiles,
    newlyLinkedProfiles: run.newlyLinkedProfiles,
    repeatedUpdates: run.repeatedUpdates,
    queue: queueStats(remaining, state.profiles),
    metrics,
    restoredSubscriptions: 0,
    messagesSent: 0
  };
  if (state.lastRun.status === "completed") state.lastSuccessfulRun = state.lastRun;
  state.throughputRuns = [...(state.throughputRuns || []), state.lastRun].slice(-120);
  await putJson(storage, `${SYNC_PREFIX}/runs/${scheduledAt.replace(/[:.]/g, "-")}.json`, state.lastRun);
  await putJson(storage, SYNC_STATE_KEY, state);
  releaseCommittedOperations();
  await env.syncApiLimiter.persist();
  return { syncStatus: "ACTIVE", checkpoint: state.checkpoint, ...state.lastRun, totals: state.totals };
}

export async function readVistosLeadHubProfileSyncStatus(env) {
  const state = await getJson(bucket(env), SYNC_STATE_KEY);
  if (!state) {
    const status = { syncStatus: "BLOCKED", reason: "not_initialized" };
    return { ...status, monitoring: classifyVistosLeadHubSyncHealth(status) };
  }
  const lock = await getJson(bucket(env), WRITER_LOCK_KEY);
  const business = await getJson(bucket(env), BUSINESS_STATE_KEY);
  const attempt = await getJson(bucket(env), LAST_ATTEMPT_KEY);
  const lastRun = validDate(state.lastRun?.finishedAt);
  const latestFailure = attempt?.status === "RETRY_WAIT" && (!state.lastFailure || Date.parse(attempt.finishedAt) > Date.parse(state.lastFailure.at))
    ? { batchId: attempt.batchId, code: attempt.reason, at: attempt.finishedAt,
      retryCount: attempt.retryCount, upstreamStatus: attempt.upstreamStatus } : state.lastFailure;
  const failureAfterSuccess = latestFailure && (!lastRun || Date.parse(latestFailure.at) > lastRun.getTime());
  const current = !state.safetyIncident && !failureAfterSuccess && lastRun && Date.now() - lastRun.getTime() < 15 * 60 * 1000 && state.lastRun?.status === "completed";
  const csvItems = Array.isArray(state.csvBatch?.items) ? state.csvBatch.items : [];
  const csvCounts = csvItems.reduce((counts, item) => {
    const status = clean(item?.status).toUpperCase() || "UNKNOWN";
    counts[status] = (counts[status] || 0) + 1;
    return counts;
  }, { RESERVED: 0, CHECKED: 0, SKIP: 0, ADOPTED: 0, QUARANTINED: 0 });
  const csvBatch = state.csvBatch ? {
    id: clean(state.csvBatch.id) || null,
    phase: clean(state.csvBatch.phase) || "UNKNOWN",
    scope: clean(state.csvBatch.scope) || null,
    counts: { ...csvCounts, total: csvItems.length },
    armedAt: state.csvBatch.armedAt || null,
    validUntil: state.csvBatch.validUntil || null,
    submittedObservedAt: state.csvBatch.submittedObservedAt || null,
    receiptStored: Boolean(clean(state.csvBatch.receipt)),
    importSubmitted: Boolean(clean(state.csvBatch.receipt) && state.csvBatch.submittedObservedAt),
    importConfirmed: state.csvBatch.phase === "ADOPTED",
    finalIdentityCheckedAt: state.csvBatch.finalIdentityCheckedAt || state.csvBatch.exportCompletedAt || null
  } : null;
  const lockStartedAt = validDate(lock?.startedAt);
  const lockActive = Boolean(lock && lock.phase !== "RELEASED");
  const status = {
    syncStatus: lockActive ? "WRITER_BUSY_OR_RECONCILIATION_REQUIRED" : current ? state.status : "BLOCKED",
    storedStatus: state.status,
    lastRunCurrent: Boolean(current),
    trigger: "Cloudflare Cron + Durable Object",
    intervalMinutes: 1,
    checkpoint: state.checkpoint,
    capturedCheckpoint: state.capturedCheckpoint || state.checkpoint,
    appliedCheckpoint: state.appliedCheckpoint || null,
    lastConfirmedContact: state.lastConfirmedContact || null,
    lastSuccessfulAt: state.lastSuccessfulRun?.finishedAt || (state.lastRun?.status === "completed" ? state.lastRun.finishedAt : null),
    lastAttempt: attempt,
    recordRetries: {
      pending: Object.values(state.recordRetries || {}).filter(item => !item.quarantined).length,
      quarantined: Object.values(state.recordRetries || {}).filter(item => item.quarantined).length,
      attempts: Object.values(state.recordRetries || {}).reduce((sum, item) => sum + item.attempts, 0)
    },
    initializedAt: state.initializedAt,
    baselineRunId: state.baselineRunId,
    apiReadValidation: state.apiReadValidation,
    pending: state.pending?.length || 0,
    totals: state.totals,
    lastRun: state.lastRun,
    lastRunSummary: state.lastRun ? {
      status: state.lastRun.status || null,
      startedAt: state.lastRun.startedAt || null,
      finishedAt: state.lastRun.finishedAt || null,
      durationMs: Number(state.lastRun.durationMs || 0),
      created: Number(state.lastRun.created || 0),
      updated: Number(state.lastRun.updated || 0),
      deactivated: Number(state.lastRun.deactivated || 0),
      noChange: Number(state.lastRun.no_change || 0),
      skipped: Number(state.lastRun.skipped || 0),
      failed: Number(state.lastRun.failed || 0),
      retryCount: Number(state.lastRun.retryCount || 0),
      readbackConfirmed: Number(state.lastRun.readbackConfirmed || 0),
      newlyCompletedProfiles: Number(state.lastRun.newlyCompletedProfiles || 0),
      repeatedUpdates: Number(state.lastRun.repeatedUpdates || 0),
      rateLimits: Number(state.lastRun.metrics?.rateLimits || 0),
      restoredSubscriptions: Number(state.lastRun.restoredSubscriptions || 0),
      messagesSent: Number(state.lastRun.messagesSent || 0)
    } : null,
    lastFailure: latestFailure || null,
    lastFailureCurrent: Boolean(failureAfterSuccess),
    safetyIncident: state.safetyIncident || null,
    quarantinedProfiles: Object.keys(state.quarantinedIdentities || {}).length,
    profileReadRejectedRecords: Object.keys(state.profileReadRejections || {}).length,
    historicalImport: state.historicalImport || null,
    identityChecksPending: Object.keys(state.identityPending || {}).length,
    identityExport: state.identityExport ? { status: state.identityExport.status, requestedAt: state.identityExport.requestedAt } : null,
    identityExportRetry: state.identityExportRetry || null,
    lastIdentityExport: state.lastIdentityExport || null,
    csvBatch,
    writerLock: {
      active: lockActive,
      batchId: lock?.owner || null,
      phase: lock?.phase || (lock ? "PROCESSING" : null),
      expiresAt: lock?.expiresAt || null,
      recoveryDue: recoveryDue(lock),
      retryCount: lock?.retryCount || 0,
      reason: lock?.reason || null,
      nextAttemptAt: lock?.nextAttemptAt || null,
      startedAt: lock?.startedAt || null,
      ageSeconds: lockStartedAt ? Math.max(0, Math.floor((Date.now() - lockStartedAt.getTime()) / 1000)) : null
    },
    businessRelations: business ? { startedAt: business.startedAt, completedAt: business.completedAt || null,
      blocks: business.blocks, results: business.summary } : null,
    subscriptionsWriteEnabled: false,
    historicalBulkImportEnabled: Boolean(state.historicalImport),
    messagesEnabled: false
  };
  return { ...status, monitoring: classifyVistosLeadHubSyncHealth(status) };
}

export const __test = {
  recordRetryReady,
  canRetryRecord,
  csvExportProfiles,
  csvFirstName,
  csvReservationMatches,
  adoptCsvItem,
  canIsolateProfileReadRejection,
  applyProfileReadRejections,
  API_SPACING_MS,
  retryAfterSeconds,
  profileConcurrency,
  recordThroughputControl,
  leadHubRequest,
  readbackProfile,
  createApiLimiter,
  processBoundedProfiles,
  serialExecutor,
  queueStats,
  pendingClass,
  classifyHistoricalOrigins,
  refreshPendingIntent,
  hydrateBusinessRow,
  profileIdentityMatches,
  tagDataMatches,
  businessFlagsFor,
  businessFlagsForProfile,
  compactBusinessRow,
  verifyBusinessPasses,
  BUSINESS_DEFINITIONS,
  refreshDeltaIdentities,
  prioritizePending,
  contactReadColumns,
  sourceValues,
  commitSourceVersion,
  readCampaignSafety,
  upsertActiveProfile,
  parseSubscriptionSafety,
  assertSafetyUnchanged,
  assertModifiedWindow,
  profileUserId,
  tagPayload,
  fingerprint,
  PROFILE_BATCH_LIMIT,
  TAG_NAME
};
