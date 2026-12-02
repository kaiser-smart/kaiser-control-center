import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getModuleDatabase } from "../functions/_lib/databases.js";
import { canReuseSyncedMessage, isDataBoxPlusDatabaseOverloaded, loadSyncMessageRows, syncMessageKey } from "../functions/_lib/data-box-plus-sync-policy.js";

const message = { isdsMessageId: "123", direction: "received", senderName: "Sender", senderBoxId: "sender1", recipientName: "Recipient", recipientBoxId: "target1", subject: "Envelope", deliveredAt: "2026-09-25T08:00:00Z", acceptedAt: "2026-09-25T08:01:00Z", hasAttachments: true };
const row = { id: "stored", isds_message_id: "123", direction: "received", sender_name: "Sender", sender_box_id: "sender1", recipient_name: "Recipient", recipient_box_id: "target1", subject: "Envelope", delivered_at: message.deliveredAt, received_at: message.acceptedAt, attachment_status: "Stažená", status: "Vyřešeno", assigned_to: "owner", archive_status: "archived" };
assert.equal(canReuseSyncedMessage(row, message), true);
assert.equal(canReuseSyncedMessage(null, message), false);
for (const field of ["isdsMessageId", "direction", "senderName", "senderBoxId", "recipientName", "recipientBoxId", "subject", "deliveredAt", "acceptedAt"]) {
  assert.equal(canReuseSyncedMessage(row, { ...message, [field]: "changed" }), false, field);
}
for (const attachment_status of ["Čeká na doručení", "Nepodařilo se stáhnout", "Text zatím nenačten", "Dostupná", ""]) {
  assert.equal(canReuseSyncedMessage({ ...row, attachment_status }, message), false, attachment_status);
}
assert.equal(canReuseSyncedMessage({ ...row, attachment_status: "Dostupná" }, { ...message, hasAttachments: false }), true);
assert.equal(canReuseSyncedMessage({ ...row, direction: "sent" }, { ...message, direction: "sent" }), true);

const source = readFileSync(new URL("../functions/_lib/data-box-plus-store.js", import.meta.url), "utf8");
const upsertSource = source.slice(source.indexOf("async function upsertMessage("), source.indexOf("async function sha256Hex("));
const upsert = new Function("canReuseSyncedMessage", `
  const cleanString = value => String(value ?? "").trim();
  const normalizeDirection = value => value === "sent" ? "sent" : "received";
  const messageRecordId = () => "message";
  ${upsertSource}
  return upsertMessage;
`)(canReuseSyncedMessage);
let reads = 0;
const db = { prepare(sql) {
  assert.match(sql, /^SELECT/);
  reads++;
  return { bind() { return this; }, async first() { return row; } };
} };
const original = structuredClone(row);
for (let i = 0; i < 200; i++) assert.deepEqual(await upsert(db, {}, {}, { id: "box" }, message), { state: "skipped", attachmentsDownloaded: 0 });
assert.equal(reads, 200);
assert.deepEqual(row, original, "An unchanged envelope must not reset completed work, assignment or archive state");

// Header completion must not disable the abort deadline for a stalled body.
const client = readFileSync(new URL("../functions/_lib/data-box-isds-client.js", import.meta.url), "utf8");
const requestSource = client.slice(client.indexOf("async function withTimeout("), client.indexOf("function createMessageFileXml("));
let expire, cleared = false, bodyStarted = false;
const soap = new Function("setTimeout", "clearTimeout", `
  const ISDS_TIMEOUT_MS = 25000;
  const soapEnvelope = () => "request";
  const authHeader = () => "test";
  const assertIsdsStatus = () => {};
  ${requestSource}
  return soapRequest;
`)((callback) => { expire = callback; return 1; }, () => { cleared = true; });
const request = soap({ infoEndpointUrl: "https://isds.invalid" }, "test", "", undefined, async (_, { signal }) => ({
  status: 200,
  text: () => { bodyStarted = true; return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("body aborted")), { once: true })); }
}));
await Promise.resolve(); await Promise.resolve();
assert.equal(bodyStarted, true);
assert.equal(cleared, false, "Deadline remains active while reading the body");
expire();
await assert.rejects(request, /body aborted/);
assert.equal(cleared, true);
console.log("DZ sync: unchanged messages avoid writes; changed/pending messages retry; full-body timeout verified");

let batchReads = 0;
const many = Array.from({ length: 200 }, (_, i) => ({ ...message, isdsMessageId: String(i) }));
const stored = await loadSyncMessageRows({ prepare(sql) {
  assert.match(sql, /WHERE mailbox_id = \? AND isds_message_id IN/);
  assert.doesNotMatch(sql, /SELECT\s+\*|summary|facts_json|extracted_text/i);
  assert.match(sql, /attachment_status/);
  return { bind(box, ...ids) {
    assert.equal(box, "box"); assert.ok(ids.length <= 80);
    return { async all() {
      batchReads++;
      return { results: ids.map(id => ({ ...row, isds_message_id: id })) };
    } };
  } };
} }, "box", many);
assert.equal(batchReads, 3);
const forbiddenDb = { prepare() { throw new Error("Unchanged envelopes must not issue per-message queries"); } };
for (const item of many) {
  assert.deepEqual(await upsert(forbiddenDb, {}, {}, { id: "box" }, item, {
    existing: stored.get(syncMessageKey(item.isdsMessageId, item.direction))
  }), { state: "skipped", attachmentsDownloaded: 0 });
}
assert.equal(stored.get(syncMessageKey("0", "sent")), undefined, "Directions never collide");
console.log("200 unchanged messages handled in three reads, no writes or external calls");

const syncSource = source.slice(source.indexOf("export async function runDataBoxPlusSync("), source.indexOf("export async function listDataBoxPlusMailboxes("));
const sync = new Function("isDataBoxPlusDatabaseOverloaded", `
 const withDataBoxPlusSyncDatabaseRetry = db => db;
 const dataBoxPlusDatabase = () => ({ prepare: () => ({ bind() { return this; }, run: async () => ({}) }) });
 const cleanString = v => String(v ?? "");
 const numberValue = v => Number(v || 0);
 const closeStaleSyncRuns = async () => {};
 const createSyncRun = async () => "run";
 const dataBoxPlusAccountConfigs = async env => env.accounts;
 const ensureDataBoxPlusMailboxes = async env => { env.bootstrapCalls = (env.bootstrapCalls || 0) + 1; };
 const plusMailboxId = account => account.id;
 const ensureMailbox = async (_, account) => ({id: account.id});
 const fetchDataBoxMessageMetadata = async (_, account) => {
   if (account.fail) throw new Error("ISDS unavailable");
   return { messages: [] };
 };
 const loadSyncMessageRows = async () => new Map();
 const updateMailboxCounters = async () => {};
 const finishSyncRun = async () => {};
 ${syncSource.replace("export async function", "async function")}
 return runDataBoxPlusSync;
`)(isDataBoxPlusDatabaseOverloaded);
assert.equal((await sync({accounts:[{id:"one"},{id:"two",fail:true}]})).status,"partial","Healthy mailboxes with no new messages still count as success");
assert.equal((await sync({accounts:[{id:"one",fail:true}]})).status,"failed");
assert.equal((await sync({accounts:[{id:"one"}]})).status,"success");
console.log("Sync audit distinguishes partial mailbox failures from no-change success");

const isolatedEnv = {accounts:[{id:"one"},{id:"two",fail:true}]};
const isolated = await sync(isolatedEnv, null, {mailboxId:"one"});
assert.equal(isolated.mailboxCount, 1);
assert.equal(isolated.status, "success", "Scoped batch must not contact another mailbox");
assert.equal(isolatedEnv.bootstrapCalls || 0, 0, "Scoped sync must not scan and rewrite every other mailbox");

const overloaded = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
assert.equal(isDataBoxPlusDatabaseOverloaded(overloaded), true);
assert.equal(isDataBoxPlusDatabaseOverloaded({cause: overloaded}), true);
assert.equal(isDataBoxPlusDatabaseOverloaded(new Error("D1_ERROR: no such table: data_box_plus_messages")), false);
assert.equal(isDataBoxPlusDatabaseOverloaded(new Error("ISDS login rejected")), false);

// Exercise the real mailbox, envelope lookup, counters and audit SQL through
// separate SQLite bindings and the production domain router. ISDS and secrets
// are isolated; overload faults can be injected at either binding boundary.
const sqlSync = new Function("getModuleDatabase", "loadSyncMessageRows", "canReuseSyncedMessage", "syncMessageKey", "isDataBoxPlusDatabaseOverloaded", `
 const cleanString = value => String(value ?? "").trim();
 const numberValue = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
 const normalizeDirection = value => value === "sent" ? "sent" : "received";
 const idValue = prefix => prefix + "-" + crypto.randomUUID();
 const messageRecordId = () => "unchanged-message";
 const rowToMailbox = row => row && {id:row.id,name:row.name,slot:row.slot};
 ${source.slice(source.indexOf("const MAILBOX_IDS ="), source.indexOf("function cleanString(" )).replace("export class", "class")}
 ${source.slice(source.indexOf("function dbError("), source.indexOf("function sourceDataBoxIdForSlot("))}
 const withDataBoxPlusSyncDatabaseRetry = db => db;
 const dataBoxPlusDatabase = env => getModuleDatabase(env, {moduleName:"data-box-plus-test",allowedDomains:["core","messages","audit","archive"]});
 const dataBoxPlusAccountConfigs = async env => { if (env.configError) throw env.configError; return env.accounts; };
 const ensureDataBoxPlusMailboxes = async env => { env.bootstrapCalls = (env.bootstrapCalls || 0) + 1; };
 const fetchDataBoxMessageMetadata = async (env, account) => ({messages:env.metadata.get(account.id) || []});
 ${source.slice(source.indexOf("async function ensureMailbox("), source.indexOf("async function upsertAttachment("))}
 ${source.slice(source.indexOf("async function createSyncRun("), source.indexOf("export async function ensureDataBoxPlusMailboxes("))}
 ${upsertSource.replace("async function upsertMessage(", "async function unchangedUpsertMessage(")}
 const upsertMessage = (db, env, ...args) => env.upsert ? env.upsert(db, env, ...args) : unchangedUpsertMessage(db, env, ...args);
 ${syncSource.replace("export async function", "async function")}
 return runDataBoxPlusSync;
`)(getModuleDatabase, loadSyncMessageRows, canReuseSyncedMessage, syncMessageKey, isDataBoxPlusDatabaseOverloaded);

function syncFixture() {
  const trace = [];
  const state = {before:null};
  const stores = {};
  const env = {accounts:[],metadata:new Map()};
  for (const domain of ["core", "messages", "audit", "archive"]) {
    const sqlite = new DatabaseSync(":memory:");
    stores[domain] = sqlite;
    env[`DB_${domain.toUpperCase()}`] = {prepare(sql) {
      let params = [];
      const execute = mode => {
        const query = {domain,sql,params:[...params],mode};
        trace.push(query);
        state.before?.(query);
        const statement = sqlite.prepare(sql);
        if (mode === "run") return {success:true,meta:{changes:Number(statement.run(...params).changes)}};
        const rows = statement.all(...params);
        return mode === "first" ? rows[0] || null : {results:rows};
      };
      return {bind(...values) { params = values; return this; }, async run() { return execute("run"); }, async all() { return execute("all"); }, async first() { return execute("first"); }};
    }};
  }
  stores.core.exec(`CREATE TABLE data_box_plus_mailboxes (
    id TEXT PRIMARY KEY, name TEXT, company TEXT, isds_id TEXT, slot INTEGER,
    connection_status TEXT, last_sync_status TEXT, last_sync_message TEXT,
    last_sync_at TEXT, updated_at TEXT, new_count INTEGER, due_count INTEGER, problem_count INTEGER
  )`);
  stores.messages.exec(`CREATE TABLE data_box_plus_messages (
    id TEXT PRIMARY KEY, mailbox_id TEXT, isds_message_id TEXT, direction TEXT,
    sender_name TEXT, sender_box_id TEXT, recipient_name TEXT, recipient_box_id TEXT,
    subject TEXT, delivered_at TEXT, received_at TEXT, attachment_status TEXT,
    status TEXT, assigned_to TEXT, archive_status TEXT, summary TEXT, facts_json TEXT
  )`);
  stores.audit.exec(`CREATE TABLE data_box_plus_sync_runs (
    id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, status TEXT, trigger_type TEXT,
    created_by_user_id TEXT, mailbox_count INTEGER, messages_found INTEGER,
    messages_downloaded INTEGER, attachments_downloaded INTEGER, errors TEXT
  )`);
  for (let slot = 1; slot <= 6; slot++) {
    const id = `dbp-test-${slot}`;
    env.accounts.push({id,slot,label:`Configuration ${slot}`,configured:true});
    stores.core.prepare(`INSERT INTO data_box_plus_mailboxes
      (id,name,company,isds_id,slot,connection_status,last_sync_status,last_sync_message)
      VALUES (?, ?, ?, ?, ?, 'ready', 'success', 'previous success')
    `).run(id, `Saved mailbox ${slot}`, `Saved company ${slot}`, `target${slot}`, slot);
  }
  const metadata = Array.from({length:46}, (_, index) => ({...message,isdsMessageId:String(index)}));
  env.metadata.set("dbp-test-1", metadata);
  const insert = stores.messages.prepare(`INSERT INTO data_box_plus_messages
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const item of metadata) insert.run(`stored-${item.isdsMessageId}`, "dbp-test-1", item.isdsMessageId,
    item.direction, item.senderName, item.senderBoxId, item.recipientName, item.recipientBoxId,
    item.subject, item.deliveredAt, item.acceptedAt, "Stažená", "Vyřešeno", "owner", "archived", "large-summary".repeat(1000), "{}");
  return {env,trace,state,stores,close() { for (const db of Object.values(stores)) db.close(); }};
}

{
  const fixture = syncFixture();
  try {
    const before = fixture.stores.core.prepare("SELECT * FROM data_box_plus_mailboxes WHERE id <> 'dbp-test-1' ORDER BY id").all();
    const result = await sqlSync(fixture.env, null, {mailboxId:"dbp-test-1"});
    assert.equal(result.status, "success");
    assert.equal(result.messagesFound, 46);
    assert.equal(result.messagesDownloaded, 0);
    assert.equal(fixture.env.bootstrapCalls || 0, 0);
    assert.deepEqual(fixture.stores.core.prepare("SELECT * FROM data_box_plus_mailboxes WHERE id <> 'dbp-test-1' ORDER BY id").all(), before);
    assert.equal(fixture.stores.core.prepare("SELECT name FROM data_box_plus_mailboxes WHERE id = 'dbp-test-1'").get().name, "Saved mailbox 1");
    const messageQueries = fixture.trace.filter(query => query.domain === "messages");
    assert.equal(messageQueries.length, 2, "46 unchanged envelopes need one indexed lookup and one mailbox counter query");
    for (const query of messageQueries) {
      assert.match(query.sql, /WHERE mailbox_id = \?/);
      assert.equal(query.mode === "run", false);
      assert.doesNotMatch(query.sql, /SELECT\s+\*|summary|facts_json/i);
    }
    assert.equal(fixture.trace.some(query => query.domain === "archive"), false);
    assert.equal(fixture.stores.messages.prepare("SELECT COUNT(*) AS n FROM data_box_plus_messages WHERE status='Vyřešeno' AND assigned_to='owner' AND archive_status='archived'").get().n, 46);
  } finally { fixture.close(); }
}

{
  const fixture = syncFixture();
  try {
    let upserts = 0;
    fixture.env.upsert = async () => {
      if (++upserts === 6) throw overloaded;
      return {state:"updated",attachmentsDownloaded:0};
    };
    fixture.state.before = query => {
      if (query.domain === "core" && /last_sync_status = 'failed'/.test(query.sql)) throw overloaded;
    };
    const result = await sqlSync(fixture.env, null, {mailboxId:"dbp-test-1"});
    assert.equal(result.status, "failed");
    assert.equal(result.mailboxCount, 1);
    assert.equal(result.messagesFound, 46);
    assert.equal(result.messagesDownloaded, 5);
    assert.equal(upserts, 6, "A partially completed importer must not be automatically repeated");
    assert.deepEqual(result.errors, [{mailboxId:"dbp-test-1",message:overloaded.message,code:"data_box_plus_database_overloaded",statusWriteFailed:true,statusWriteErrorCode:"data_box_plus_database_overloaded"}]);
    const audit = fixture.stores.audit.prepare("SELECT * FROM data_box_plus_sync_runs WHERE id = ?").get(result.syncRunId);
    assert.equal(audit.status, "failed");
    assert.equal(audit.messages_downloaded, 5);
    assert.deepEqual(JSON.parse(audit.errors), result.errors, "CORE failure cannot discard the mailbox identity or original cause from AUDIT");
  } finally { fixture.close(); }
}

{
  const fixture = syncFixture();
  try {
    fixture.state.before = query => {
      if (query.domain === "core" && /INSERT INTO data_box_plus_mailboxes/.test(query.sql) && query.params[0] === "dbp-test-1") throw overloaded;
    };
    const result = await sqlSync(fixture.env);
    assert.equal(result.status, "partial");
    assert.equal(result.mailboxCount, 6);
    assert.equal(result.errors[0].mailboxId, "dbp-test-1", "Even pre-fetch mailbox setup failure retains the target ID");
    assert.equal(result.errors[0].code, "data_box_plus_database_overloaded");
    assert.equal(fixture.stores.core.prepare("SELECT last_sync_status FROM data_box_plus_mailboxes WHERE id='dbp-test-6'").get().last_sync_status, "success");
  } finally { fixture.close(); }
}

{
  const fixture = syncFixture();
  try {
    fixture.env.configError = overloaded;
    await assert.rejects(sqlSync(fixture.env, null, {mailboxId:"dbp-test-1"}), error =>
      error.status === 503 && error.code === "data_box_plus_database_overloaded"
    );
    const mailbox = fixture.stores.core.prepare("SELECT * FROM data_box_plus_mailboxes WHERE id='dbp-test-1'").get();
    assert.equal(mailbox.last_sync_status, "failed", "A pre-loop configuration failure invalidates the previously successful snapshot");
    assert.equal(mailbox.last_sync_message, overloaded.message);
    assert.equal(fixture.trace.filter(query => query.domain === "core" && /last_sync_status = 'failed'/.test(query.sql)).length, 1);
    const audit = fixture.stores.audit.prepare("SELECT * FROM data_box_plus_sync_runs").get();
    assert.equal(audit.status, "failed");
    assert.equal(audit.mailbox_count, 0);
    assert.deepEqual(JSON.parse(audit.errors), [{mailboxId:"dbp-test-1",message:overloaded.message,code:"data_box_plus_database_overloaded"}]);
  } finally { fixture.close(); }
}

{
  const fixture = syncFixture();
  try {
    fixture.env.configError = overloaded;
    fixture.state.before = query => {
      if (query.domain === "audit" && /SET finished_at = \?, status = \?/.test(query.sql)) throw new Error("Audit unavailable");
    };
    await assert.rejects(sqlSync(fixture.env, null, {mailboxId:"dbp-test-1"}), error =>
      error.status === 503 && error.code === "data_box_plus_database_overloaded"
    );
    const audit = fixture.stores.audit.prepare("SELECT * FROM data_box_plus_sync_runs").get();
    assert.equal(audit.status, "running", "An unavailable audit store must not be replaced with a fictional success");
    assert.equal(fixture.stores.core.prepare("SELECT last_sync_status FROM data_box_plus_mailboxes WHERE id='dbp-test-1'").get().last_sync_status, "failed");
  } finally { fixture.close(); }
}
console.log("D1 sync: scoped real SQL, bounded envelope reads, overload identity, partial progress and audit failures verified");

const aggregateSource = source.slice(source.indexOf("export async function completeDataBoxPlusSync("), source.indexOf("export async function runDataBoxPlusSync("));
const aggregate = new Function(`
 const MAX_MAILBOX_SLOT = 9999;
 const cleanString = v => String(v ?? "").trim();
 const numberValue = v => Number(v || 0);
 class DataBoxPlusStoreError extends Error {}
 const withDataBoxPlusSyncDatabaseRetry = db => db;
 const dataBoxPlusDatabase = env => env;
 const createSyncRun = async () => "aggregate";
 const finishSyncRun = async (db, id, patch) => { db.saved = patch; };
 const rowToSyncRun = row => ({status:row.status,messagesFound:row.messages_found,messagesDownloaded:row.messages_downloaded,attachmentsDownloaded:row.attachments_downloaded,errors:JSON.parse(row.errors || "[]")});
 ${aggregateSource.replace("export async function", "async function")}
 return completeDataBoxPlusSync;
`)();
const auditRows = {
 good: {finished_at:"finished",mailbox_count:1,status:"success",messages_found:5,messages_downloaded:2,attachments_downloaded:1},
 bad: {finished_at:"finished",mailbox_count:1,status:"failed",messages_found:0,messages_downloaded:0,attachments_downloaded:0,errors:'[{"message":"ISDS login rejected"}]'},
 incomplete: {finished_at:null,mailbox_count:1,status:"running"}
};
const auditDb = {prepare() {return {bind(id) {return {first:async () => auditRows[id]};}};}};
const result = await aggregate(auditDb, {}, [
 {mailboxId:"one",syncRunId:"good",messagesFound:999},
 {mailboxId:"one",syncRunId:"good"},
 {mailboxId:"two",syncRunId:"bad"},
 {mailboxId:"three",syncRunId:"incomplete"},
 {mailboxId:"four"}
]);
assert.equal(result.status,"partial");
assert.equal(result.mailboxCount,4);
assert.equal(result.messagesFound,5,"Totals are read from the server audit, not the scheduler payload");
assert.equal(result.errors.length,3);
assert.equal(auditDb.saved.finishedAt.length > 0,true);
assert.equal((await aggregate(auditDb, {}, [{mailboxId:"one",syncRunId:"good"}])).status,"success");
assert.equal((await aggregate(auditDb, {}, [{mailboxId:"one",syncRunId:"bad"}])).status,"failed");
assert.equal((await aggregate(auditDb, {}, [])).status,"failed");
console.log("Mailbox aggregate audit: server totals, deduplication, missing/failed batches and final status verified");


await import("./data-box-plus-archive-retry.test.mjs");
