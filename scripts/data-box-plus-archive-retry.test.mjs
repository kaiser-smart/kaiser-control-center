import assert from "node:assert/strict";
import { retryDataBoxPlusArchiveWrite } from "../functions/_lib/data-box-plus-sync-policy.js";
const overloaded = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
let calls = 0, waits = [];
assert.deepEqual(await retryDataBoxPlusArchiveWrite(async () => { calls++; if(calls === 1) throw overloaded; return {meta:{changes:1}}; }, async ms => waits.push(ms)), {meta:{changes:1}});
assert.equal(calls, 2);
assert.deepEqual(waits,[11500]);
calls=0; waits=[];
await assert.rejects(retryDataBoxPlusArchiveWrite(async () => {calls++; throw overloaded;},async ms=>waits.push(ms)),e=>e===overloaded);
assert.equal(calls,2); assert.equal(waits.length,1);
for (const error of [new Error("no such table"), new Error("ISDS login rejected")]) {
  calls=0;
  await assert.rejects(retryDataBoxPlusArchiveWrite(async()=>{calls++;throw error;},async()=>assert.fail("must not retry")),e=>e===error);
  assert.equal(calls,1);
}
assert.equal(await retryDataBoxPlusArchiveWrite(async()=>42,async()=>assert.fail("no wait on success")),42);
console.log("Archive retry: success, cooldown, one retry limit and non-overload errors verified");

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const source = readFileSync(new URL("../functions/_lib/data-box-plus-store.js", import.meta.url),"utf8");
const queueSource=source.slice(source.indexOf("async function queueDataBoxPlusArchiveObject("),source.indexOf("async function putImmutableArchiveObject("));
let retries=0;
const queue=new Function("retryDataBoxPlusArchiveWrite", `
const cleanString = v => String(v ?? "").trim();
const normalizeDirection = v => v === "sent" ? "sent" : "received";
${queueSource}
return queueDataBoxPlusArchiveObject;
`)(operation=>retryDataBoxPlusArchiveWrite(operation,async ms=>{assert.equal(ms,11500);retries++;}));
const sqlite=new DatabaseSync(":memory:");
sqlite.exec("CREATE TABLE data_box_plus_archive_objects(id TEXT PRIMARY KEY,mailbox_id TEXT,message_id TEXT,isds_message_id TEXT,direction TEXT,status TEXT,updated_at TEXT, UNIQUE(mailbox_id,isds_message_id,direction))");
let fail=true;
const db={prepare(sql){return {bind(...params){return {async run(){if(fail){fail=false;throw overloaded;} return sqlite.prepare(sql).run(...params);}};}};}};
await queue(db,"box","message","123","received");
assert.equal(retries,1);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM data_box_plus_archive_objects").get().n,1);
sqlite.exec("UPDATE data_box_plus_archive_objects SET status='completed'");
await queue(db,"box","message","123","received");
assert.equal(sqlite.prepare("SELECT status FROM data_box_plus_archive_objects").get().status,"completed");
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM data_box_plus_archive_objects").get().n,1);
sqlite.close();
console.log("Production archive upsert: cooldown recovery, no duplicates, completed archive preserved");

const { withDataBoxPlusSyncDatabaseRetry } = await import("../functions/_lib/data-box-plus-sync-policy.js");
let budgetCalls=0, budgetWaits=0;
const binding={prepare(sql) {return {databaseDomain:"messages",bind(...args){assert.deepEqual(args,["box"]);return this;},async all(){budgetCalls++;if(budgetCalls<3)throw new Error(overloaded.message);return {results:[{id:"saved"}]};},async run(){throw new Error(overloaded.message);}};}};
const retried=withDataBoxPlusSyncDatabaseRetry(binding,async ms=>{assert.equal(ms,11500);budgetWaits++;});
assert.deepEqual(await retried.prepare("SELECT id FROM data_box_plus_messages WHERE mailbox_id=?").bind("box").all(),{results:[{id:"saved"}]});
assert.equal(budgetCalls,3); assert.equal(budgetWaits,2);
await assert.rejects(retried.prepare("UPDATE data_box_plus_messages SET status=?").run(),e=>e.databaseDomain==="messages" && e.databaseOperation.startsWith("UPDATE"));
assert.equal(budgetWaits,2,"Later SQL must not reset the mailbox retry budget");
console.log("Mailbox SQL retry: bound reads recover, total cooldown budget bounded, failure domain retained");



