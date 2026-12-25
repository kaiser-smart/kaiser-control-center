import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../workers/data-box-automation-runner.js";
import { runDataBoxAutomation } from "../functions/_lib/data-box-automation-runner.js";

const manifest = readFileSync(new URL("../wrangler.data-box-automation-runner.toml", import.meta.url), "utf8");
const configured = [...manifest.matchAll(/^binding\s*=\s*"(DB_\w+)"/gm)].map(([, name]) => name);
assert.deepEqual(configured.sort(), ["DB_AUDIT", "DB_CORE", "DB_MESSAGES"]);
assert.match(manifest, /DATA_BOX_AUTOMATION_MODE = "dry-run"/);
assert.match(manifest, /crons = \["\*\/30 \* \* \* \*"\]/);

// Three separate in-memory stores. No legacy inbox, action tables, network or credentials.
const core = new DatabaseSync(":memory:");
const messages = new DatabaseSync(":memory:");
const audit = new DatabaseSync(":memory:");
core.exec(`CREATE TABLE module_rules (
  id TEXT PRIMARY KEY, module_key TEXT, status TEXT, is_automation INTEGER, trigger_type TEXT,
  cloud_runner TEXT, schedule_cron TEXT, conditions_json TEXT, actions_json TEXT
)`);
messages.exec(`CREATE TABLE data_box_plus_messages (
  id TEXT PRIMARY KEY, direction TEXT, mailbox_id TEXT, isds_message_id TEXT,
  sender_name TEXT, sender_box_id TEXT, recipient_name TEXT, recipient_box_id TEXT,
  subject TEXT, delivered_at TEXT, received_at TEXT, stored_at TEXT
)`);
audit.exec(`CREATE TABLE module_automation_runner_runs (
  id TEXT PRIMARY KEY, module_key TEXT, runner_name TEXT, started_at TEXT, scheduled_at TEXT,
  finished_at TEXT, triggered_by TEXT, status TEXT, rules_total INTEGER, dry_run_count INTEGER,
  skipped_count INTEGER, failed_count INTEGER, message TEXT, error_code TEXT, d1_binding TEXT,
  database_name TEXT, cron TEXT, time_zone TEXT, created_at TEXT
)`);

function d1(db) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      const bind = (...values) => ({
        bind,
        all: async () => ({ results: statement.all(...values) }),
        run: async () => {
          assert.equal(db, audit);
          assert.equal(statement.run(...values).changes, 1);
          return { success: true };
        }
      });
      return bind();
    }
  };
}
const env = { DB_CORE: d1(core), DB_MESSAGES: d1(messages), DB_AUDIT: d1(audit), DATA_BOX_AUTOMATION_MODE: "dry-run" };
const addRule = core.prepare(`INSERT INTO module_rules VALUES
  (?, ?, 'active', 1, 'time', 'data-box-cloud-runner', '*/30 * * * *', ?, ?)`);
const addMessage = messages.prepare(`INSERT INTO data_box_plus_messages VALUES
  (?, ?, ?, 'test-isds', 'Úřad', 'sender', 'Příjemce', 'box', 'Výzva', NULL, NULL, ?)`);
const conditions = JSON.stringify({ anySender: ["urad"], anyText: ["vyzva"], mailboxIds: ["one"] });
const archive = JSON.stringify({ type: "ARCHIVE" });
const email = JSON.stringify({ type: "SEND_EMAIL", recipients: ["Test@example.invalid", "test@example.invalid"] });
const last = () => audit.prepare("SELECT * FROM module_automation_runner_runs ORDER BY rowid DESC LIMIT 1").get();
async function probe(overrides = {}, mode = "dry-run") {
  const result = await runDataBoxAutomation({ ...env, ...overrides }, {
    mode, confirmed: mode === "live", triggeredBy: "cloudflare-cron"
  });
  const row = last();
  assert.equal(row.id, result.runnerRunId);
  assert.equal(row.status, result.status);
  assert.equal(row.module_key, "data-box-plus");
  assert.ok(row.finished_at);
  assert.equal(row.failed_count, row.status === "error" ? 1 : 0);
  return row;
}
try {
  assert.equal((await worker.fetch(null, env)).status, 200);
  assert.equal((await worker.fetch(null, { ...env, DB_MESSAGES: undefined })).status, 503);
  assert.equal((await worker.fetch(null, { ...env, DATA_BOX_AUTOMATION_MODE: "live" })).status, 503);
  assert.equal((await probe()).status, "skipped");
  for (let i = 0; i < 7; i++) addRule.run(String(i), "data-box", conditions, i < 3 ? archive : email);
  addMessage.run("a", "received", "one", "2026-02-02");
  addMessage.run("b", "sent", "one", "2026-02-03");
  addMessage.run("c", "received", "other", "2026-02-04");
  const baseline = () => [core, messages].map((db) => db.prepare("SELECT total_changes() n").get().n);
  const before = baseline();
  for (const scheduledTime of [1800000, 3600000]) {
    const waits = [];
    await worker.scheduled({ scheduledTime }, env, { waitUntil: (promise) => waits.push(promise) });
    assert.equal(waits.length, 1);
    await waits[0];
    const row = last();
    assert.equal(row.scheduled_at, new Date(scheduledTime).toISOString());
    assert.equal(row.status, "dry_run");
    assert.equal(row.rules_total, 7);
    assert.equal(row.dry_run_count, 7);
    assert.match(row.message, /pravidla 7, přijaté zprávy 2, shody 7, unikátní akce 2/);
    assert.doesNotMatch(row.message, /example|Výzva|Úřad|test-isds/);
  }
  assert.equal((await probe({ DB_MESSAGES: null })).error_code, "database_binding_missing");
  assert.equal((await probe({}, "live")).error_code, "data_box_live_not_enabled");
  assert.deepEqual(baseline(), before);
  addRule.run("new", "data-box-plus", conditions, archive);
  assert.equal((await probe()).error_code, "data_box_rules_overlap");
  core.exec("UPDATE module_rules SET status = 'inactive' WHERE module_key = 'data-box'");
  assert.equal((await probe()).dry_run_count, 1);
  core.exec("UPDATE module_rules SET conditions_json = '{' WHERE id = 'new'");
  assert.equal((await probe()).error_code, "data_box_rule_unsupported");
  core.prepare("UPDATE module_rules SET conditions_json = ?, actions_json = ? WHERE id = 'new'")
    .run(conditions, JSON.stringify({ type: "SEND_EMAIL", recipients: [] }));
  assert.equal((await probe()).error_code, "data_box_rule_unsupported");
  core.prepare("UPDATE module_rules SET actions_json = ?, trigger_type = 'event' WHERE id = 'new'").run(archive);
  assert.equal((await probe()).error_code, "data_box_schedule_unsupported");
  core.exec("UPDATE module_rules SET trigger_type = 'time' WHERE id = 'new'");
  for (let i = 0; i < 100; i++) addMessage.run("extra-" + i, "received", "other", "2026-02-05");
  assert.match((await probe()).message, /přijaté zprávy 100, shody 0/);
  for (let i = 0; i < 100; i++) addRule.run("new-" + i, "data-box-plus", conditions, archive);
  assert.equal((await probe()).error_code, "data_box_rule_overflow");
  assert.equal(audit.prepare("SELECT COUNT(*) n FROM module_automation_runner_runs WHERE status = 'running'").get().n, 0);
} finally {
  for (const db of [core, messages, audit]) db.close();
}
console.log("data-box DS+ scheduled preview regression tests passed");
