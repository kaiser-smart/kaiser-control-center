import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getModuleDatabase } from "../functions/_lib/databases.js";
import {
  DataBoxIsdsError,
  dataBoxIsdsAccountFromCredentials,
  dataBoxIsdsAccountConfigs,
  dataBoxIsdsStatus
} from "../functions/_lib/data-box-isds-client.js";
import { isDataBoxPlusDatabaseOverloaded } from "../functions/_lib/data-box-plus-sync-policy.js";

// Exercise the real CRUD/bootstrap implementation without loading unrelated
// notification integrations. SQL routing, schemas, transactions and encryption
// are real; every database and credential below is an isolated test fixture.
const source = readFileSync(new URL("../functions/_lib/data-box-plus-store.js", import.meta.url), "utf8")
  .replace(/^import\s[\s\S]*?;\s*$/gm, "")
  .replace(/^export /gm, "");
const dependencies = {
  crypto: webcrypto,
  getModuleDatabase,
  DataBoxIsdsError,
  dataBoxIsdsAccountFromCredentials,
  dataBoxIsdsAccountConfigs,
  dataBoxIsdsStatus,
  isDataBoxPlusDatabaseOverloaded,
  fetch() { throw new Error("Mailbox identity tests must never use the network"); }
};
const store = new Function(...Object.keys(dependencies), `${source}\nreturn {
  plusMailboxId, legacyMailboxSlot, fallbackAccountForMailbox, fallbackAccountMap,
  mailboxRowByIdOrSlot, mailboxRowsWithCredentials, rowToMailbox,
  dataBoxPlusAccountConfigs, dataBoxPlusSendingAccount,
  ensureDataBoxPlusMailboxes, saveDataBoxPlusMailbox,
  importDataBoxPlusCredentialsFromDataBox, encryptCredential, decryptCredential
};`)(...Object.values(dependencies));

const legacyIds = [
  "dbp-kaiser-servis", "dbp-kaiser-technology", "dbp-nanolab-plus",
  "dbp-nanolab-shop", "dbp-lefleur", "dbp-kaiserman-fond"
];
const fundId = legacyIds[5];
const user = { id: "fixture-admin", name: "Fixture administrator" };
const migrations = {
  core: ["core/0003_remaining_core_schema.sql", ["data_boxes", "data_box_plus_mailboxes", "data_box_plus_credentials"]],
  messages: ["messages/0005_remaining_messages_schema.sql", ["data_box_messages", "data_box_plus_messages", "data_box_plus_action_log"]],
  archive: ["archive/0002_remaining_archive_schema.sql", ["data_box_plus_archive_objects", "data_box_plus_archive_backfills"]]
};

function d1Fixture(domain) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  if (migrations[domain]) {
    const [path, tables] = migrations[domain];
    const migration = readFileSync(new URL(`../migrations/modular/${path}`, import.meta.url), "utf8");
    for (const table of tables) {
      const statement = migration.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
      assert.ok(statement, `Actual schema must contain ${table}`);
      sqlite.exec(statement[0]);
    }
  }
  const binding = {
    sqlite,
    batches: [],
    beforeBatch: null,
    failStatement: null,
    prepare(sql) {
      function statement(values = []) {
        return {
          sql, values,
          bind(...args) { return statement(args); },
          async first(column) {
            const row = sqlite.prepare(sql).get(...values);
            return column ? row?.[column] ?? null : row ?? null;
          },
          async all() { return { results: sqlite.prepare(sql).all(...values) }; },
          async run() { return execute(this); }
        };
      }
      return statement();
    },
    async batch(statements) {
      binding.beforeBatch?.();
      binding.batches.push(statements.map(({ sql }) => sql));
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map(execute);
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  function execute(statement) {
    if (binding.failStatement?.test(statement.sql)) throw new Error("Injected test transaction failure");
    const result = sqlite.prepare(statement.sql).run(...statement.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
  return binding;
}

async function fixture(t, { vault = true, active = 0 } = {}) {
  const env = {
    DB_CORE: d1Fixture("core"), DB_MESSAGES: d1Fixture("messages"),
    DB_ARCHIVE: d1Fixture("archive"), DB_AUDIT: d1Fixture("audit"),
    DATA_BOX_PLUS_CREDENTIALS_KEY: "isolated-test-key-not-a-production-secret",
    DATA_BOX_ISDS_ENABLED: "true",
    DATA_BOX_ISDS_BASE_URL: "https://isds.invalid"
  };
  t.after(() => {
    for (const key of ["DB_CORE", "DB_MESSAGES", "DB_ARCHIVE", "DB_AUDIT"]) env[key].sqlite.close();
  });
  for (let slot = 1; slot <= 6; slot += 1) {
    env[`DATA_BOX_ISDS_USERNAME_${slot}`] = `fixture-legacy-user-${slot}`;
    env[`DATA_BOX_ISDS_PASSWORD_${slot}`] = `fixture-legacy-password-${slot}`;
    env[`DATA_BOX_ISDS_ID_${slot}`] = `legacy${slot}`;
    env[`DATA_BOX_ISDS_LABEL_${slot}`] = `Fixture legacy ${slot}`;
    env.DB_CORE.sqlite.prepare(`INSERT INTO data_box_plus_mailboxes
      (id, name, company, isds_id, slot, connection_status, last_sync_status, last_sync_message)
      VALUES (?, ?, ?, ?, ?, 'ready', 'failed', 'Fixture prior sync failure')`)
      .run(legacyIds[slot - 1], `Fixture mailbox ${slot}`, `Fixture company ${slot}`, `box000${slot}`, slot);
    env.DB_CORE.sqlite.prepare("INSERT INTO data_boxes (id, label, isds_id) VALUES (?, ?, ?)")
      .run(slot === 1 ? "kaiser-primary" : `kaiser-data-box-${slot}`, `Fixture source ${slot}`, `source${slot}`);
  }
  if (vault) {
    const username = await store.encryptCredential(env, "fixture-vault-user");
    const password = await store.encryptCredential(env, "fixture-vault-password");
    env.DB_CORE.sqlite.prepare(`INSERT INTO data_box_plus_credentials
      (id, mailbox_id, slot, username_ciphertext, username_hint, password_ciphertext, active,
       last_rotated_at, created_by_user_id, updated_by_user_id)
      VALUES ('fixture-fund-credential', ?, 6, ?, 'fi••••er', ?, ?, '2026-01-01T00:00:00Z', 'fixture-creator', 'fixture-creator')`)
      .run(fundId, username, password, active);
  }
  env.DB_MESSAGES.sqlite.prepare(`INSERT INTO data_box_plus_messages
    (id, mailbox_id, isds_message_id, subject, status, archive_status)
    VALUES ('fixture-fund-message', ?, 'fixture-isds-message', 'Fixture history', 'Vyřešeno', 'archived')`).run(fundId);
  env.DB_ARCHIVE.sqlite.prepare(`INSERT INTO data_box_plus_archive_objects
    (id, mailbox_id, message_id, isds_message_id, direction, message_storage_key, status)
    VALUES ('fixture-fund-archive', ?, 'fixture-fund-message', 'fixture-isds-message', 'received', 'fixture/original.zfo', 'verified')`).run(fundId);
  return {
    env,
    core: env.DB_CORE.sqlite,
    message: () => env.DB_MESSAGES.sqlite.prepare("SELECT * FROM data_box_plus_messages WHERE id = 'fixture-fund-message'").get(),
    archive: () => env.DB_ARCHIVE.sqlite.prepare("SELECT * FROM data_box_plus_archive_objects WHERE id = 'fixture-fund-archive'").get(),
    mailbox: (id = fundId) => env.DB_CORE.sqlite.prepare("SELECT * FROM data_box_plus_mailboxes WHERE id = ?").get(id),
    credential: (id = fundId) => env.DB_CORE.sqlite.prepare("SELECT * FROM data_box_plus_credentials WHERE mailbox_id = ?").get(id),
    save: (body) => store.saveDataBoxPlusMailbox(env, user, body)
  };
}

function newMailbox(slot = 6) {
  return {
    slot, name: "Fixture Nanolab", company: "Fixture Nanolab company", isdsId: "newbox1",
    username: "fixture-new-user", password: "fixture-new-password", active: true
  };
}

test("mailbox identity is independent of display order", () => {
  assert.equal(store.plusMailboxId({ id: fundId, slot: 7 }), fundId);
  assert.equal(store.plusMailboxId({ id: "dbp-mailbox-fixture-new", slot: 6 }), "dbp-mailbox-fixture-new");
  assert.equal(store.plusMailboxId({ id: "kaiser-data-box-6", slot: 6 }), fundId);
  assert.equal(store.legacyMailboxSlot({ id: fundId, slot: 7 }), 6);
  assert.equal(store.legacyMailboxSlot({ id: "dbp-mailbox-fixture-new", slot: 6 }), 0);
});

test("unknown explicit ID cannot edit the occupant of its requested slot", async (t) => {
  const f = await fixture(t);
  const before = f.mailbox();
  assert.equal(await store.mailboxRowByIdOrSlot(getModuleDatabase(f.env, {
    moduleName: "identity-test", allowedDomains: ["core"], defaultDomain: "core"
  }), "dbp-missing", 6), null);
  await assert.rejects(f.save({ ...newMailbox(), id: "dbp-missing" }), { status: 404 });
  assert.deepEqual(f.mailbox(), before);
  assert.equal(f.env.DB_CORE.batches.length, 0);
});

test("creating at an occupied slot rejects without replacing credentials or history", async (t) => {
  const f = await fixture(t);
  const before = [f.mailbox(), f.credential(), f.message(), f.archive()];
  await assert.rejects(f.save(newMailbox()), { status: 409 });
  assert.deepEqual([f.mailbox(), f.credential(), f.message(), f.archive()], before);
  assert.equal(f.env.DB_CORE.batches.length, 0);
});

test("move inactive fund to 7, then add a distinct Nanolab at 6, preserving history and ciphertext", async (t) => {
  const f = await fixture(t);
  const oldCredential = f.credential();
  const oldMessage = f.message();
  const oldArchive = f.archive();
  const moved = await f.save({ id: fundId, slot: 7, name: "Fixture renamed fund" });
  assert.equal(moved.mailbox.id, fundId);
  assert.equal(moved.mailbox.slot, 7);
  assert.equal(moved.mailbox.credentialActive, false);
  assert.equal(moved.mailbox.hasCredentials, false);
  const currentCredential = f.credential();
  for (const key of ["id", "mailbox_id", "username_ciphertext", "username_hint", "password_ciphertext", "active", "last_rotated_at", "created_at", "created_by_user_id"]) {
    assert.equal(currentCredential[key], oldCredential[key], key);
  }
  assert.equal(currentCredential.slot, 7);
  const created = await f.save(newMailbox());
  assert.match(created.mailbox.id, /^dbp-mailbox-[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  assert.notEqual(created.mailbox.id, fundId);
  assert.notEqual(created.mailbox.id, "dbp-kaiser-holding");
  assert.equal(f.mailbox(created.mailbox.id).slot, 6);
  assert.equal(f.credential(created.mailbox.id).slot, 6);
  assert.deepEqual(f.message(), oldMessage);
  assert.deepEqual(f.archive(), oldArchive);
  assert.equal(await store.decryptCredential(f.env, f.credential(created.mailbox.id).password_ciphertext), "fixture-new-password");
  assert.equal(f.env.DB_CORE.batches.length, 2);
  assert.ok(f.env.DB_CORE.batches.every((batch) => batch.length === 2), "Mailbox and credential changes share one CORE transaction");
  assert.equal(f.env.DB_MESSAGES.batches.length + f.env.DB_ARCHIVE.batches.length + f.env.DB_AUDIT.batches.length, 0);
  const audits = f.env.DB_MESSAGES.sqlite.prepare("SELECT action_payload FROM data_box_plus_action_log").all();
  assert.equal(audits.length, 2);
  assert.doesNotMatch(JSON.stringify(audits), /fixture-(new|vault|legacy)-(user|password)|v1:/);
});

test("bootstrap reads preserve moved metadata, source joins and inactive vault", async (t) => {
  const f = await fixture(t);
  await f.save({ id: fundId, slot: 7, name: "Fixture renamed fund", company: "Fixture renamed company", isdsId: "fundnew" });
  const created = await f.save(newMailbox());
  const credentialBefore = f.credential();
  const messageBefore = f.message();
  await store.ensureDataBoxPlusMailboxes(f.env);
  await store.ensureDataBoxPlusMailboxes(f.env);
  const fund = f.mailbox();
  assert.equal(fund.slot, 7);
  assert.equal(fund.name, "Fixture renamed fund");
  assert.equal(fund.company, "Fixture renamed company");
  assert.equal(fund.isds_id, "fundnew");
  assert.equal(fund.connection_status, "waiting");
  assert.equal(fund.last_sync_status, "failed");
  assert.equal(f.mailbox(created.mailbox.id).slot, 6);
  assert.equal(f.mailbox("dbp-kaiser-holding"), undefined);
  assert.deepEqual(f.credential(), credentialBefore);
  assert.deepEqual(f.message(), messageBefore);
  const rows = await store.mailboxRowsWithCredentials(getModuleDatabase(f.env, {
    moduleName: "identity-test", allowedDomains: ["core", "messages", "archive", "audit"], defaultDomain: "messages"
  }));
  assert.equal(rows.find((row) => row.id === fundId).source_data_box_isds_id, "source6");
  assert.equal(rows.find((row) => row.id === created.mailbox.id).source_data_box_isds_id, null);
  assert.equal(rows.find((row) => row.id === fundId).archive_total_messages, 1);
  const configs = await store.dataBoxPlusAccountConfigs(f.env);
  assert.equal(configs.some((account) => account.id === fundId), false, "Inactive vault suppresses configured legacy secrets");
  const nanolab = configs.find((account) => account.id === created.mailbox.id);
  assert.equal(nanolab.slot, 6);
  assert.equal(nanolab.username, "fixture-new-user");
  assert.equal(configs.some((account) => account.username === "fixture-legacy-user-6"), false);
  assert.equal(await store.dataBoxPlusSendingAccount(f.env, { id: fundId, slot: 6 }), null);
  assert.equal(await store.dataBoxPlusSendingAccount(f.env, { id: "dbp-missing", slot: 6 }), null);
});

test("metadata-only move without a vault keeps the immutable legacy credential source", async (t) => {
  const f = await fixture(t, { vault: false });
  await f.save({ id: fundId, slot: 7, name: "Fixture legacy fund moved", isdsId: "fundnew" });
  assert.equal(f.credential(), undefined, "Metadata edits do not create an empty vault");
  const created = await f.save(newMailbox());
  await store.ensureDataBoxPlusMailboxes(f.env);
  const configs = await store.dataBoxPlusAccountConfigs(f.env);
  const fund = configs.find((account) => account.id === fundId);
  assert.equal(fund.slot, 7);
  assert.equal(fund.label, "Fixture legacy fund moved");
  assert.equal(fund.isdsId, "fundnew");
  assert.equal(fund.username, "fixture-legacy-user-6");
  assert.equal(fund.password, "fixture-legacy-password-6");
  assert.equal(configs.find((account) => account.id === created.mailbox.id).username, "fixture-new-user");
  const fallback = store.fallbackAccountForMailbox(store.fallbackAccountMap(f.env), f.mailbox());
  assert.equal(fallback.username, "fixture-legacy-user-6");
  assert.equal(store.fallbackAccountForMailbox(store.fallbackAccountMap(f.env), f.mailbox(created.mailbox.id)), undefined);
});

test("an active vault continues to resolve by stable mailbox ID after a move", async (t) => {
  const f = await fixture(t, { active: 1 });
  await f.save({ id: fundId, slot: 7 });
  const account = await store.dataBoxPlusSendingAccount(f.env, { id: fundId, slot: 6 });
  assert.equal(account.id, fundId);
  assert.equal(account.slot, 7);
  assert.equal(account.username, "fixture-vault-user");
});

test("incomplete first credentials and encryption failure cannot partially save metadata", async (t) => {
  const f = await fixture(t, { vault: false });
  const before = f.mailbox();
  await assert.rejects(f.save({ id: fundId, slot: 7, username: "fixture-incomplete" }), { status: 400 });
  assert.deepEqual(f.mailbox(), before);
  delete f.env.DATA_BOX_PLUS_CREDENTIALS_KEY;
  await assert.rejects(f.save({ ...newMailbox(7), id: fundId }), { status: 503, code: "data_box_plus_credentials_key_missing" });
  assert.deepEqual(f.mailbox(), before);
  assert.equal(f.credential(), undefined);
  assert.equal(f.env.DB_CORE.batches.length, 0);
});

test("a failing credential write rolls back the mailbox metadata in the same transaction", async (t) => {
  const f = await fixture(t);
  const before = [f.mailbox(), f.credential(), f.message()];
  f.env.DB_CORE.failStatement = /INSERT INTO data_box_plus_credentials/;
  await assert.rejects(f.save({ id: fundId, slot: 7, name: "Must roll back" }));
  assert.deepEqual([f.mailbox(), f.credential(), f.message()], before);
  assert.equal(f.env.DB_MESSAGES.sqlite.prepare("SELECT COUNT(*) AS count FROM data_box_plus_action_log").get().count, 0);
});

test("a credential-slot conflict also rolls back the metadata move", async (t) => {
  const f = await fixture(t);
  // A preexisting inconsistent row is possible because mailbox.slot is not UNIQUE.
  f.core.prepare(`INSERT INTO data_box_plus_credentials (id, mailbox_id, slot, active)
    VALUES ('fixture-conflicting-credential', ?, 7, 0)`).run(legacyIds[0]);
  const before = [f.mailbox(), f.credential()];
  await assert.rejects(f.save({ id: fundId, slot: 7 }), { status: 409 });
  assert.deepEqual([f.mailbox(), f.credential()], before);
});

test("a slot claimed after preflight cannot cause a duplicate slot or partial credential move", async (t) => {
  const f = await fixture(t);
  const before = [f.mailbox(), f.credential()];
  f.env.DB_CORE.beforeBatch = () => {
    f.env.DB_CORE.beforeBatch = null;
    f.core.prepare("INSERT INTO data_box_plus_mailboxes (id, name, slot) VALUES ('dbp-race-winner', 'Fixture winner', 7)").run();
  };
  await assert.rejects(f.save({ id: fundId, slot: 7 }), { status: 409 });
  assert.deepEqual([f.mailbox(), f.credential()], before);
  assert.equal(f.core.prepare("SELECT COUNT(*) AS count FROM data_box_plus_mailboxes WHERE slot = 7").get().count, 1);
  assert.equal(f.env.DB_MESSAGES.sqlite.prepare("SELECT COUNT(*) AS count FROM data_box_plus_action_log").get().count, 0);
});

test("legacy credential import keeps moved identity and cannot overwrite the new slot-6 mailbox", async (t) => {
  const f = await fixture(t, { vault: false });
  await f.save({ id: fundId, slot: 7, name: "Fixture imported fund", company: "Fixture fund company", isdsId: "fundnew" });
  const created = await f.save(newMailbox());
  const newCredential = f.credential(created.mailbox.id);
  const oldMessage = f.message();
  await store.importDataBoxPlusCredentialsFromDataBox(f.env, user);
  assert.equal(f.mailbox().slot, 7);
  assert.equal(f.mailbox().name, "Fixture imported fund");
  assert.equal(f.mailbox().company, "Fixture fund company");
  assert.equal(f.mailbox().isds_id, "fundnew");
  assert.equal(f.credential().slot, 7);
  assert.equal(await store.decryptCredential(f.env, f.credential().username_ciphertext), "fixture-legacy-user-6");
  assert.deepEqual(f.credential(created.mailbox.id), newCredential);
  assert.deepEqual(f.message(), oldMessage);
});
