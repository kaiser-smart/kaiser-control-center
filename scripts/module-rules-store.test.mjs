import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
  createModuleRule, updateModuleRule, setModuleRuleStatus, getModuleRule,
  listModuleRuleAuditLog, replayModuleRuleAudit
} from '../functions/_lib/module-rules-store.js';
import { bindSmartConnectorActor } from '../functions/_lib/smart-connector-actor.js';
import { onRequestPost as deactivateRule } from '../functions/api/modules/[moduleKey]/rules/[id]/deactivate.js';

const RULE_ID = 'jobs-vistos-read';
const USER = { id: 'rules-admin' };
const ORIGINAL_TIME = '2026-12-05T20:00:00.000Z';
const schema = path => readFileSync(new URL(`../migrations/${path}`, import.meta.url), 'utf8');
const tableSchema = (path, table) => {
  const found = schema(path).match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\([\\s\\S]*?;`));
  assert.ok(found, `real migration must define ${table}`);
  return found[0];
};

class TestD1 {
  constructor(name) {
    this.name = name;
    this.sqlite = new DatabaseSync(':memory:');
    this.calls = [];
    this.fail = null;
    this.afterRun = null;
    this.beforeBatch = null;
  }
  prepare(sql) {
    const owner = this;
    const statement = (values = []) => ({
      bind(...args) { return statement(args); },
      execute(method) {
        owner.calls.push({ sql, values, method });
        if (owner.fail?.(sql, values, method)) throw new Error(`injected_${owner.name}_failure`);
        const prepared = owner.sqlite.prepare(sql);
        if (method === 'first') return prepared.get(...values) || null;
        if (method === 'all') return { success: true, results: prepared.all(...values) };
        const result = { success: true, meta: prepared.run(...values) };
        owner.afterRun?.(sql, values, result);
        return result;
      },
      async first() { return this.execute('first'); },
      async all() { return this.execute('all'); },
      async run() { return this.execute('run'); }
    });
    return statement();
  }
  async batch(statements) {
    await this.beforeBatch?.();
    this.sqlite.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.execute('run'));
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

function fixture(t) {
  const core = new TestD1('core'), audit = new TestD1('audit');
  t.after(() => { core.sqlite.close(); audit.sqlite.close(); });
  core.sqlite.exec(schema('modular/core/0001_core_foundation.sql'));
  core.sqlite.exec(tableSchema('modular/core/0003_remaining_core_schema.sql', 'module_rules'));
  core.sqlite.exec(tableSchema('modular/core/0003_remaining_core_schema.sql', 'users'));
  audit.sqlite.exec(tableSchema('modular/audit/0003_remaining_audit_schema.sql', 'module_rule_audit_log'));
  core.sqlite.prepare(`INSERT INTO module_rules
    (id,module_key,title,type,status,conditions_json,actions_json,is_automation,trigger_type,created_at,updated_at)
    VALUES (?,'jobs','Vistos read runner','automation','active','{"enabled":true}','{"run":"read-only"}',1,'time',?,?)`)
    .run(RULE_ID, ORIGINAL_TIME, ORIGINAL_TIME);
  core.sqlite.prepare('INSERT INTO users (id,name,role,status,active,created_at,updated_at) VALUES (?,?,?,\'active\',1,?,?)')
    .run(USER.id, 'Rules admin', 'admin', ORIGINAL_TIME, ORIGINAL_TIME);
  return { core, audit, env: { APP_ENV: 'production', DB_CORE: core, DB_AUDIT: audit } };
}

const workflows = f => f.core.sqlite.prepare('SELECT * FROM cross_database_workflows ORDER BY rowid').all().map(row => ({ ...row }));
const auditRows = f => f.audit.sqlite.prepare('SELECT * FROM module_rule_audit_log ORDER BY rowid').all().map(row => ({ ...row }));
const ruleRows = f => f.core.sqlite.prepare('SELECT * FROM module_rules ORDER BY id').all().map(row => ({ ...row }));
const withoutDelivery = ({ auditDelivery, ...rule }) => rule;
const isWrite = call => !/^\s*SELECT\b/i.test(call.sql);

test('create, update and status changes commit to separate CORE/AUDIT databases with exact audit snapshots', async t => {
  const f = fixture(t);
  const created = await createModuleRule(f.env, 'jobs', { title: 'Žluťoučký test', conditions: { count: 2 }, actions: { next: 'check' } }, USER);
  assert.equal(created.auditDelivery.status, 'delivered');
  assert.deepEqual(withoutDelivery(created), await getModuleRule(f.env, 'jobs', created.id));
  const updated = await updateModuleRule(f.env, 'jobs', created.id, { title: 'Changed', conditionsJson: '{ "count": 3 }', actions: { next: 'wait' } }, USER);
  assert.deepEqual(updated.conditions, { count: 3 });
  assert.deepEqual(updated.actions, { next: 'wait' });
  const active = await setModuleRuleStatus(f.env, 'jobs', created.id, 'active', USER);
  const inactive = await setModuleRuleStatus(f.env, 'jobs', created.id, 'inactive', USER);
  assert.equal((await getModuleRule(f.env, 'jobs', created.id)).status, 'inactive');
  const records = auditRows(f), expected = [created, updated, active, inactive];
  assert.deepEqual(records.map(record => record.action), ['create', 'update', 'activate', 'deactivate']);
  for (let index = 0; index < records.length; index++) {
    assert.deepEqual(JSON.parse(records[index].after_json), withoutDelivery(expected[index]));
    assert.deepEqual(JSON.parse(records[index].before_json), index ? withoutDelivery(expected[index - 1]) : null);
    assert.equal(records[index].id, expected[index].auditDelivery.workflowId);
  }
  assert.equal(workflows(f).length, 4);
  assert.ok(workflows(f).every(row => row.status === 'completed'));
  assert.equal(f.core.sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='module_rule_audit_log'").get().n, 0);
  assert.equal(f.audit.sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='module_rules'").get().n, 0);
});

test('failed durable outbox insertion rolls back every rule mutation', async t => {
  for (const change of [
    f => createModuleRule(f.env, 'jobs', { title: 'must roll back' }, USER),
    f => updateModuleRule(f.env, 'jobs', RULE_ID, { title: 'must roll back' }, USER),
    f => setModuleRuleStatus(f.env, 'jobs', RULE_ID, 'inactive', USER)
  ]) {
    const f = fixture(t), before = ruleRows(f);
    f.core.fail = sql => /INSERT INTO cross_database_workflows/i.test(sql);
    await assert.rejects(() => change(f));
    assert.deepEqual(ruleRows(f), before);
    assert.deepEqual(workflows(f), []);
    assert.deepEqual(auditRows(f), []);
  }
});

test('AUDIT outage preserves the committed change and complete canonical record; GET remains read-only', async t => {
  for (const change of [
    f => createModuleRule(f.env, 'jobs', { title: 'new during audit outage', conditions: { exact: '001.00' } }, USER),
    f => updateModuleRule(f.env, 'jobs', RULE_ID, { title: 'updated during audit outage' }, USER),
    f => setModuleRuleStatus(f.env, 'jobs', RULE_ID, 'inactive', USER)
  ]) {
    const f = fixture(t);
    f.audit.fail = (sql, values, method) => method === 'run';
    const changed = await change(f);
    assert.equal(changed.auditDelivery.status, 'pending');
    assert.deepEqual(await getModuleRule(f.env, 'jobs', changed.id), withoutDelivery(changed));
    const pending = workflows(f);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, 'failed');
    const stored = JSON.parse(pending[0].payload_json);
    assert.deepEqual(Object.keys(stored).sort(), ['audit', 'version']);
    assert.deepEqual(JSON.parse(stored.audit.afterJson), withoutDelivery(changed));
    assert.equal(stored.audit.id, changed.auditDelivery.workflowId);
    const coreCalls = f.core.calls.length, auditCalls = f.audit.calls.length;
    await getModuleRule(f.env, 'jobs', changed.id);
    assert.deepEqual(await listModuleRuleAuditLog(f.env, 'jobs', changed.id), []);
    assert.ok(f.core.calls.slice(coreCalls).every(call => !isWrite(call)));
    assert.ok(f.audit.calls.slice(auditCalls).every(call => !isWrite(call)));
    f.audit.fail = null;
    await updateModuleRule(f.env, 'jobs', changed.id, { description: 'authorized retry' }, USER);
    assert.ok(workflows(f).every(row => row.status === 'completed'));
    assert.equal(auditRows(f).length, 2);
    const recovered = auditRows(f).find(row => row.id === stored.audit.id);
    assert.equal(recovered.before_json, stored.audit.beforeJson);
    assert.equal(recovered.after_json, stored.audit.afterJson);
    assert.equal(recovered.changed_at, stored.audit.changedAt);
  }
});

test('lost AUDIT acknowledgement and failed completion marker replay once without replaying the rule change', async t => {
  for (const failAfterAudit of [true, false]) {
    const f = fixture(t);
    if (failAfterAudit) {
      f.audit.afterRun = () => { throw new Error('lost_audit_ack'); };
    } else {
      f.core.fail = sql => /SET status='completed'/i.test(sql);
    }
    const changed = await setModuleRuleStatus(f.env, 'jobs', RULE_ID, 'inactive', USER);
    assert.equal(changed.auditDelivery.status, 'pending');
    assert.equal(auditRows(f).length, 1, 'AUDIT already contains the event although delivery was uncertain');
    const originalRules = ruleRows(f), originalAudit = auditRows(f);
    f.audit.afterRun = null; f.core.fail = null;
    assert.deepEqual(await replayModuleRuleAudit(f.env, 'jobs', RULE_ID), { delivered: 1, pending: 0 });
    assert.deepEqual(await replayModuleRuleAudit(f.env, 'jobs', RULE_ID), { delivered: 0, pending: 0 });
    assert.deepEqual(ruleRows(f), originalRules);
    assert.deepEqual(auditRows(f), originalAudit);
    assert.equal(workflows(f)[0].status, 'completed');
  }
});

test('a concurrent rule update causes a conflict without recording a mutation that did not happen', async t => {
  for (const change of [
    f => updateModuleRule(f.env, 'jobs', RULE_ID, { title: 'stale edit' }, USER),
    f => setModuleRuleStatus(f.env, 'jobs', RULE_ID, 'inactive', USER)
  ]) {
    const f = fixture(t);
    f.core.beforeBatch = () => {
      f.core.sqlite.exec("UPDATE module_rules SET title='concurrent winner',status='draft',updated_at='2099-01-01T00:00:00.000Z'");
    };
    await assert.rejects(() => change(f), error => error.code === 'module_rules_write_conflict' && error.status === 409);
    assert.equal((await getModuleRule(f.env, 'jobs', RULE_ID)).title, 'concurrent winner');
    assert.equal((await getModuleRule(f.env, 'jobs', RULE_ID)).status, 'draft');
    assert.deepEqual(workflows(f), []);
    assert.deepEqual(auditRows(f), []);
  }
});

test('rule timestamps advance even for changes within the same millisecond', async t => {
  const f = fixture(t);
  t.mock.method(Date, 'now', () => Date.parse(ORIGINAL_TIME));
  const first = await setModuleRuleStatus(f.env, 'jobs', RULE_ID, 'inactive', USER);
  const second = await updateModuleRule(f.env, 'jobs', RULE_ID, { title: 'same tick' }, USER);
  assert.equal(Date.parse(first.updatedAt), Date.parse(ORIGINAL_TIME) + 1);
  assert.equal(Date.parse(second.updatedAt), Date.parse(ORIGINAL_TIME) + 2);
});

test('a committed mutation does not become an error solely because a later rule read is unavailable', async t => {
  const f = fixture(t);
  f.core.afterRun = sql => {
    if (/INSERT INTO cross_database_workflows/i.test(sql)) {
      f.core.fail = (nextSql, values, method) => method === 'first' && /FROM module_rules/i.test(nextSql);
    }
  };
  const changed = await setModuleRuleStatus(f.env, 'jobs', RULE_ID, 'inactive', USER);
  assert.equal(changed.status, 'inactive');
  assert.equal(changed.auditDelivery.status, 'delivered');
  f.core.fail = null;
  assert.deepEqual(await getModuleRule(f.env, 'jobs', RULE_ID), withoutDelivery(changed));
});

test('the real deactivate API rejects unauthorized callers before writes and returns a verifiable inactive rule', async t => {
  const f = fixture(t);
  const request = authenticated => {
    const request = new Request(`https://smart-odpady.ai/api/modules/jobs/rules/${RULE_ID}/deactivate`, { method: 'POST' });
    if (authenticated) bindSmartConnectorActor(request, { userId: USER.id, scopes: ['smart:read', 'smart:write'] });
    return request;
  };
  const call = authenticated => deactivateRule({ env: f.env, request: request(authenticated), params: { moduleKey: 'jobs', id: RULE_ID } });
  assert.equal((await call(false)).status, 401);
  f.core.sqlite.exec("UPDATE users SET role='readonly'");
  assert.equal((await call(true)).status, 403);
  assert.equal(f.core.calls.filter(isWrite).length, 0);
  assert.equal(f.audit.calls.length, 0);
  f.core.sqlite.exec("UPDATE users SET role='admin'");
  const response = await call(true);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.rule.status, 'inactive');
  assert.equal(result.rule.auditDelivery.status, 'delivered');
  assert.equal((await getModuleRule(f.env, 'jobs', RULE_ID)).status, 'inactive');
  assert.equal(auditRows(f)[0].action, 'deactivate');
});
