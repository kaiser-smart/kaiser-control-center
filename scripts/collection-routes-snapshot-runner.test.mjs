import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { classifyCollectionSnapshotResponse, fetchCollectionRoutesSnapshot } from '../functions/_lib/collection-routes-snapshot-response.js';
import { runCollectionRoutesSnapshotAutomation } from '../functions/_lib/collection-routes-automation-runner.js';

globalThis.crypto ||= webcrypto;
// Every credential, batch and source field below is synthetic.
const ready = () => ({ apiStatus: 'ready', preview: { apiStatus: 'ready',
  batch: { id: 'synthetic-batch', apiStatus: 'ready', source: 'vistos', sourceMode: 'vistos-komunal-preview', rowCount: 3 },
  summary: { rowCount: 3, issueCount: 2 }, previewRows: [{ private: 'SYNTHETIC_PRIVATE' }] } });
const response = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const withFetch = async (fake, fn) => { const original = globalThis.fetch; globalThis.fetch = fake;
  try { return await fn(); } finally { globalThis.fetch = original; } };

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  // Use the real audit table definitions, including the slot uniqueness index.
  for (const migration of ['0015_create_module_rules.sql', '0016_create_module_automation_runner_runs.sql']) {
    sqlite.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  }
  sqlite.exec(`INSERT INTO module_rules (id,module_key,title,type,status,created_at,updated_at)
    VALUES ('collection-routes-vistos-snapshot-15m','collection-routes','synthetic','automation','active','2024-01-02T10:00:00Z','2024-01-02T10:00:00Z')`);
  const statement = (sql, values = []) => ({ sql, values,
    bind(...bound) { return statement(sql, bound); },
    async run() { return { success: true, meta: sqlite.prepare(sql).run(...values) }; },
    async first() { return sqlite.prepare(sql).get(...values) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...values) }; },
  });
  const db = { prepare: sql => statement(sql) };
  const env = { DB_AUDIT: db, DB_CORE: db, COLLECTION_ROUTES_RUNNER_TOKEN: 'synthetic-token' };
  return { sqlite, env, close: () => sqlite.close() };
}
const scheduledTime = Date.parse('2024-01-02T10:15:00Z');
const audit = sqlite => ({
  runner: sqlite.prepare('SELECT * FROM module_automation_runner_runs ORDER BY created_at,id').all(),
  automation: sqlite.prepare("SELECT * FROM module_automation_runs WHERE module_key='collection-routes'").all(),
  rule: sqlite.prepare("SELECT last_run_status,last_run_message FROM module_rules WHERE id='collection-routes-vistos-snapshot-15m'").get(),
});

test('ready response is validated and projected to scheduler metadata only', () => {
  const result = classifyCollectionSnapshotResponse(ready(), 200);
  assert.equal(result.ok, true);
  assert.deepEqual(result.preview, { apiStatus: 'ready', batch: { id: 'synthetic-batch', rowCount: 3 },
    summary: { rowCount: 3, issueCount: 2 } });
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE'), false);
});

test('malformed success cannot become a skipped or successful snapshot', () => {
  const cases = [null, [], {}, { preview: [] }, { preview: { apiStatus: 'ready' } },
    { ...ready(), apiStatus: 'waiting' }, { ...ready().preview, preview: [] }];
  for (const patch of [{ rowCount: 2 }, { rowCount: '3' }, { rowCount: 10001 }, { source: 'other' },
    { sourceMode: 'other' }, { apiStatus: 'pending' }, { id: 'synthetic\nprivate' }]) {
    const item = ready(); Object.assign(item.preview.batch, patch); cases.push(item);
  }
  for (const payload of cases) {
    const result = classifyCollectionSnapshotResponse(payload, 200);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    assert.equal(result.errorCode, 'collection_routes_pages_snapshot_invalid_response');
  }
});

test('HTTP errors preserve a safe status but never arbitrary JSON/HTML messages or codes', () => {
  for (const status of [401, 403, 429, 500, 502, 503, 524]) {
    const result = classifyCollectionSnapshotResponse({ error: 'SYNTHETIC_SECRET', code: 'synthetic_token' }, status);
    assert.equal(result.status, 'error');
    assert.equal(result.httpStatus, status);
    assert.equal(result.errorCode, `collection_routes_pages_snapshot_http_${status}`);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC_SECRET'), false);
    assert.equal(JSON.stringify(result).includes('synthetic_token'), false);
  }
  const known = classifyCollectionSnapshotResponse({ code: 'collection_routes_internal_preview_failed' }, 500);
  assert.equal(known.errorCode, 'collection_routes_internal_preview_failed');
});

test('verified capacity/configuration blocks remain separate from transport failures', () => {
  for (const code of ['collection_routes_refresh_capacity_blocked', 'collection_routes_refresh_target_full']) {
    const result = classifyCollectionSnapshotResponse({ code }, 503);
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, code);
    assert.equal(result.outcomeUncertain, false);
  }
  const config = classifyCollectionSnapshotResponse({ preview: { apiStatus: 'not_configured' } }, 200);
  assert.equal(config.status, 'blocked');
  assert.equal(config.outcomeUncertain, false);
  const waiting = classifyCollectionSnapshotResponse({ preview: { apiStatus: 'waiting', summary: { message: 'SYNTHETIC_SECRET' } } }, 200);
  assert.equal(waiting.ok, true);
  assert.equal(waiting.preview.apiStatus, 'waiting');
  assert.equal(JSON.stringify(waiting).includes('SYNTHETIC_SECRET'), false);
});

test('transport errors and invalid JSON do not retry an uncertain POST', async () => {
  for (const fake of [() => { throw new Error('SYNTHETIC_SECRET'); }, () => response('<html>SYNTHETIC_SECRET</html>', 524),
    () => response('not json')]) {
    let calls = 0;
    await withFetch(async (...args) => { calls++; return fake(...args); }, async () => {
      const result = await fetchCollectionRoutesSnapshot({ COLLECTION_ROUTES_RUNNER_TOKEN: 'synthetic-token' }, '2024-01-02T10:15:00Z', 'synthetic-runner');
      assert.equal(result.ok, false);
      assert.equal(result.status, 'error');
      assert.equal(result.outcomeUncertain, true);
      assert.equal(calls, 1);
      assert.equal(JSON.stringify(result).includes('SYNTHETIC_SECRET'), false);
    });
  }
});

test('missing token is blocked without issuing any request', async () => {
  await withFetch(() => { throw new Error('must not fetch'); }, async () => {
    const result = await fetchCollectionRoutesSnapshot({}, '2024-01-02T10:15:00Z', 'synthetic-runner');
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'collection_routes_runner_token_missing');
    assert.equal(result.outcomeUncertain, false);
  });
});

test('real runner records HTTP errors in both audit tables and rule state', async () => {
  const f = fixture();
  try { await withFetch(() => response('<html>SYNTHETIC_SECRET</html>', 524), async () => {
    const result = await runCollectionRoutesSnapshotAutomation(f.env, { scheduledTime });
    assert.equal(result.status, 'error'); assert.equal(result.errorCount, 1); assert.equal(result.skippedCount, 0);
    assert.equal(result.httpStatus, 524); assert.equal(result.errorCode, 'collection_routes_pages_snapshot_http_524');
    const a = audit(f.sqlite);
    assert.equal(a.runner.length, 1); assert.equal(a.automation.length, 1);
    assert.equal(a.runner[0].status, 'error'); assert.equal(a.runner[0].failed_count, 1);
    assert.equal(a.runner[0].skipped_count, 0); assert.equal(a.automation[0].status, 'error');
    assert.equal(a.runner[0].error_code, result.errorCode); assert.equal(a.automation[0].error_code, result.errorCode);
    assert.equal(a.rule.last_run_status, 'error'); assert.match(a.rule.last_run_message, /HTTP 524/);
    assert.equal(JSON.stringify(a).includes('SYNTHETIC_SECRET'), false);
  }); } finally { f.close(); }
});

test('runner cannot turn invalid HTTP 200 into skipped; missing configuration is blocked', async () => {
  for (const [body, expected] of [[{}, 'error'], [{ preview: { apiStatus: 'not_configured' } }, 'blocked']]) {
    const f = fixture();
    try { await withFetch(() => response(body), async () => {
      const result = await runCollectionRoutesSnapshotAutomation(f.env, { scheduledTime });
      const a = audit(f.sqlite);
      assert.equal(result.status, expected); assert.equal(a.runner[0].status, expected);
      assert.equal(a.automation[0].status, expected); assert.equal(a.rule.last_run_status, expected);
      assert.equal(a.runner[0].failed_count, expected === 'error' ? 1 : 0);
    }); } finally { f.close(); }
  }
});

test('ready and explicit waiting retain existing counters without source payloads', async () => {
  for (const [body, expected] of [[ready(), 'dry_run'], [{ preview: { apiStatus: 'waiting' } }, 'skipped']]) {
    const f = fixture();
    try { await withFetch(() => response(body), async () => {
      const result = await runCollectionRoutesSnapshotAutomation(f.env, { scheduledTime });
      const a = audit(f.sqlite);
      assert.equal(result.status, expected); assert.equal(result.errorCount, 0);
      assert.equal(a.runner[0].failed_count, 0); assert.equal(a.automation[0].status, expected);
      assert.equal(a.rule.last_run_status, expected);
      if (expected === 'dry_run') { assert.equal(result.rowCount, 3); assert.equal(result.dryRunCount, 1); }
      assert.equal(JSON.stringify({ result, a }).includes('SYNTHETIC_PRIVATE'), false);
    }); } finally { f.close(); }
  }
});

test('same failed slot is deduplicated and the next normal slot can recover', async () => {
  const f = fixture(); let calls = 0;
  try { await withFetch(() => { calls++; return calls === 1 ? response('unavailable', 503) : response(ready()); }, async () => {
    const failed = await runCollectionRoutesSnapshotAutomation(f.env, { scheduledTime });
    assert.equal(failed.status, 'error');
    const duplicate = await runCollectionRoutesSnapshotAutomation(f.env, { scheduledTime });
    assert.equal(duplicate.status, 'skipped'); assert.equal(calls, 1);
    assert.equal(audit(f.sqlite).rule.last_run_status, 'error');
    const next = await runCollectionRoutesSnapshotAutomation(f.env, { scheduledTime: scheduledTime + 900000 });
    assert.equal(next.status, 'dry_run'); assert.equal(calls, 2);
    const a = audit(f.sqlite);
    assert.equal(a.automation.length, 2);
    assert.equal(a.automation.filter(r => r.status === 'error').length, 1);
    assert.equal(a.automation.filter(r => r.status === 'dry_run').length, 1);
    assert.equal(a.runner.filter(r => r.status === 'error')[0].failed_count, 1);
  }); } finally { f.close(); }
});
