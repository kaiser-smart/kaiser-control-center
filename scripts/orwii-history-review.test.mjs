import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readOrwiiHistoryReviewStatus, runOrwiiHistoryReview } from '../functions/_lib/orwii-history-review.js';
import { normalizeOrwiiFuelTransaction } from '../functions/_lib/orwii-fuel-store.js';
import { executeOrwiiScheduled } from '../workers/orwii-fuel-sync-runner.js';

const AT = new Date('2026-12-15T12:17:00.000Z'), DAY = '2026-12-09', ACCOUNT = 'synthetic-source-account';
class Statement {
  constructor(db, sql, values = []) { this.db = db; this.sql = sql; this.values = values; }
  bind(...values) { return new Statement(this.db, this.sql, values); }
  async all() { return { success: true, results: this.db.sqlite.prepare(this.sql).all(...this.values) }; }
  async first() { return this.db.sqlite.prepare(this.sql).get(...this.values) || null; }
  async run() { return { success: true, meta: this.db.sqlite.prepare(this.sql).run(...this.values) }; }
}
class D1 {
  constructor() { this.sqlite = new DatabaseSync(':memory:'); this.sqlite.exec('PRAGMA foreign_keys=ON'); this.loseReplies = new Set(); }
  prepare(sql) { return new Statement(this, sql); }
  withSession(mode) { assert.equal(mode, 'first-primary'); return this; }
  async batch(statements) {
    const phase = statements[0].sql.startsWith('INSERT OR IGNORE') ? 'claim' : statements[0].sql.startsWith('UPDATE fleet_orwii_history_review_runs') ? 'finish' : 'read';
    this.beforeBatch?.(phase);
    this.sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await (/^\s*SELECT\b/i.test(statement.sql) ? statement.all() : statement.run()));
      this.sqlite.exec('COMMIT');
      if (this.loseReplies.delete(phase)) throw new Error('synthetic lost commit reply');
      return results;
    } catch (error) { if (this.sqlite.isTransaction) this.sqlite.exec('ROLLBACK'); throw error; }
  }
}
const sourceRow = (id = 'synthetic-tx-1', day = DAY) => ({ id, from: Date.parse(`${day}T08:00:00.000Z`), volumeInLitres: 20,
  productType: { name: 'Synthetic fuel' }, pricePerUnit: { value: 30 }, price: { value: 600 },
  vehicle: { id: 'synthetic-vehicle-source', registrationNumber: '1ZZ0001', counterType: 'OdometerInMeters', currentCounterState: 12000 },
  vehicleIdentifierValue: 'SYNTHETIC-VEHICLE-CHIP', driver: { id: 'synthetic-person-secret', name: 'Synthetic private employee' }, driverIdentifierValue: 'SYNTHETIC-PERSON-CHIP' });
function fixture({ migration = true, from = DAY } = {}) {
  const audit = new D1(), archive = new D1();
  archive.sqlite.exec(readFileSync(new URL('../migrations/0033_create_orwii_fuel_sync.sql', import.meta.url), 'utf8'));
  audit.sqlite.exec('CREATE TABLE fleet_orwii_fuel_sync_runs(id TEXT PRIMARY KEY,status TEXT,requested_from TEXT,requested_to TEXT,finished_at TEXT)');
  if (migration) audit.sqlite.exec(readFileSync(new URL('../migrations/modular/audit/20261215_orwii_history_review.sql', import.meta.url), 'utf8'));
  const addRecent = (id = 'recent-1', changes = {}) => {
    const row = { status: 'completed', from: '2026-12-12', to: '2026-12-15', finished: AT.toISOString(), ...changes };
    audit.sqlite.prepare('INSERT INTO fleet_orwii_fuel_sync_runs VALUES(?,?,?,?,?)').run(id, row.status, row.from, row.to, row.finished);
    return id;
  };
  const insert = raw => {
    const row = normalizeOrwiiFuelTransaction(raw);
    archive.sqlite.prepare(`INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,fuel_type,liters,unit_price,total_price,odometer_km,license_plate,orwii_vehicle_id,fuel_chip_id,matched_vehicle_id,match_status,match_method,source_payload_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,'vistos-confirmed','matched','manual_confirmed',?)`).run(row.externalId, row.timestamp, row.fuelType, row.liters, row.unitPrice, row.totalPrice, row.odometerKm, row.licensePlate, row.vehicleExternalId, row.chipId, JSON.stringify(raw));
  };
  const env = { DB_AUDIT: audit, DB_ARCHIVE: archive, DB_CORE: { prepare() { throw new Error('history review must never access personal decisions in CORE'); } },
    ORWII_API_BASE_URL: 'https://synthetic-orwii.invalid', ORWII_API_USERNAME: 'synthetic-only', ORWII_API_PASSWORD: 'synthetic-password',
    ORWII_IDENTITY_ACCOUNT_ID: ACCOUNT, ORWII_HISTORY_REVIEW_MODE: 'enabled', ORWII_HISTORY_REVIEW_FROM: from };
  return { env, audit, archive, addRecent, insert };
}
async function source(rows, run, override) {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url));
    assert.equal(target.origin, 'https://synthetic-orwii.invalid', 'no live source is used');
    calls.push(target);
    const overridden = await override?.(target, calls.length, init);
    if (overridden) return overridden;
    if (target.pathname === '/getShortLivedToken') return Response.json({ token: 'synthetic-secret-token' });
    if (target.pathname === '/getFillingStations') return Response.json([{ id: 'synthetic-station' }]);
    assert.equal(target.pathname, '/getRefuellings');
    const from = Number(target.searchParams.get('from')), to = Number(target.searchParams.get('to'));
    return Response.json(rows.filter(row => {
      const timestamp = row.from ?? Date.parse(row.timestamp);
      return timestamp >= from && timestamp <= to;
    }));
  };
  try { return await run(calls); } finally { globalThis.fetch = original; }
}
const options = (recentRunId = 'recent-1', now = AT) => ({ recentRunId, now, deadline: Date.now() + 30000 });
const storedState = audit => audit.sqlite.prepare('SELECT * FROM fleet_orwii_history_review_state WHERE account_id=?').get(ACCOUNT);

test('review stays off without explicit mode/start/account and requires a durable completed recent run', async () => {
  const { env, addRecent, audit } = fixture();
  await source([], async calls => {
    assert.equal((await runOrwiiHistoryReview({ ...env, ORWII_HISTORY_REVIEW_MODE: '' }, options())).status, 'disabled');
    assert.equal((await runOrwiiHistoryReview({ ...env, ORWII_HISTORY_REVIEW_FROM: '' }, options())).status, 'blocked');
    assert.equal((await runOrwiiHistoryReview({ ...env, ORWII_HISTORY_REVIEW_FROM: '2026-02-31' }, options())).status, 'blocked');
    assert.equal((await runOrwiiHistoryReview({ ...env, ORWII_IDENTITY_ACCOUNT_ID: '' }, options())).status, 'blocked');
    assert.equal((await runOrwiiHistoryReview(env, options())).reason, 'orwii_history_review_recent_required');
    addRecent('failed', { status: 'error' });
    addRecent('backlog', { to: '2026-12-14' });
    addRecent('running', { status: 'running', finished: null });
    for (const id of ['failed', 'backlog', 'running']) assert.equal((await runOrwiiHistoryReview(env, options(id))).reason, 'orwii_history_review_recent_required');
    assert.equal(calls.length, 0);
    assert.equal(audit.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_orwii_history_review_runs').get().n, 0);
  });
});

test('one verified old day advances a durable checkpoint, replay does not refetch, and ARCHIVE/CORE are unchanged', async () => {
  const { env, addRecent, audit, archive, insert } = fixture(), raw = sourceRow();
  addRecent(); insert(raw);
  const before = archive.sqlite.prepare('SELECT * FROM fleet_orwii_fuel_transactions').all();
  await source([raw], async calls => {
    const result = await runOrwiiHistoryReview(env, options());
    assert.equal(result.status, 'matched');
    assert.equal(result.day, DAY);
    assert.equal(result.sourceCount, 1);
    assert.equal(result.sourceSha256, result.storedSha256);
    assert.equal(result.commitReadback, true);
    assert.equal(result.checkpoint.nextDay, '2026-12-10');
    assert.equal(storedState(audit).next_day, '2026-12-10');
    assert.equal(storedState(audit).revision, 2);
    assert.equal(storedState(audit).lease_run_id, null);
    assert.equal(calls.length, 3);
    const replay = await runOrwiiHistoryReview(env, options());
    assert.equal(replay.replayed, true);
    assert.equal(replay.runId, result.runId);
    assert.equal(calls.length, 3);
    const status = await readOrwiiHistoryReviewStatus(env, AT);
    assert.equal(status.status, 'matched');
    assert.equal(status.changedWindows.count, 0);
    assert.equal(status.stale, false);
    assert.ok(!JSON.stringify(status).includes('synthetic-person-secret'));
    assert.ok(!JSON.stringify(status).includes('Synthetic private employee'));
    assert.ok(!JSON.stringify(status).includes('SYNTHETIC-PERSON-CHIP'));
  });
  assert.deepEqual(archive.sqlite.prepare('SELECT * FROM fleet_orwii_fuel_transactions').all(), before);
});

test('quantity/person/source removals and additions are detected, kept for review and never applied automatically', async () => {
  const { env, addRecent, audit, archive, insert } = fixture(), raw = sourceRow();
  addRecent(); insert(raw); insert(sourceRow('synthetic-removed'));
  const updated = { ...raw, volumeInLitres: 25, driver: { ...raw.driver, name: 'Synthetic corrected employee' } };
  await source([updated, sourceRow('synthetic-added')], async () => {
    const result = await runOrwiiHistoryReview(env, options());
    assert.equal(result.status, 'changed');
    assert.equal(result.sourceCount, 2); assert.equal(result.storedCount, 2);
    assert.equal(result.changedCount, 1); assert.equal(result.missingCount, 1); assert.equal(result.unexpectedCount, 1);
    assert.notEqual(result.sourceSha256, result.storedSha256);
    assert.equal(storedState(audit).next_day, '2026-12-10');
    const status = await readOrwiiHistoryReviewStatus(env, AT);
    assert.equal(status.changedWindows.count, 1);
    assert.equal(status.changedWindows.first[0].day, DAY);
    assert.equal(status.requiresExplicitCorrection, true);
  });
  const rows = archive.sqlite.prepare('SELECT * FROM fleet_orwii_fuel_transactions ORDER BY external_id').all();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.liters === 20 && row.match_method === 'manual_confirmed' && row.matched_vehicle_id === 'vistos-confirmed'));
  assert.ok(rows.every(row => JSON.parse(row.source_payload_json).driver.name === 'Synthetic private employee'));
});

test('UTC windows and equivalent source timestamps include stored offsets by their actual instant', async () => {
  const { env, addRecent, insert } = fixture(); addRecent();
  const inside = { ...sourceRow(), from: undefined, timestamp: '2026-12-10T00:30:00+02:00' };
  const outside = { ...sourceRow('synthetic-previous-day'), from: undefined, timestamp: '2026-12-09T00:30:00+02:00' };
  insert(inside); insert(outside);
  await source([{ ...inside, timestamp: '2026-12-09T22:30:00.000Z' }], async () => {
    const result = await runOrwiiHistoryReview(env, options());
    assert.equal(result.status, 'matched');
    assert.equal(result.sourceCount, 1); assert.equal(result.storedCount, 1);
    assert.equal(result.sourceSha256, result.storedSha256);
  });
});

test('completed windows wrap to the approved start and only a later matched recheck clears the current difference', async () => {
  const { env, addRecent, archive, insert } = fixture(), raw = sourceRow();
  addRecent('recent-1', { from: '2026-12-10' }); insert(raw);
  await source([{ ...raw, volumeInLitres: 25 }], async () => {
    assert.equal((await runOrwiiHistoryReview(env, options())).status, 'changed');
  });
  addRecent('recent-2', { from: '2026-12-10' });
  await source([raw], async () => {
    const second = await runOrwiiHistoryReview(env, options('recent-2', new Date(+AT + 3600000)));
    assert.equal(second.day, DAY); assert.equal(second.cycle, 2); assert.equal(second.status, 'matched');
    const status = await readOrwiiHistoryReviewStatus(env, new Date(+AT + 3600000));
    assert.equal(status.changedWindows.count, 0);
  });
  assert.equal(archive.sqlite.prepare('SELECT liters FROM fleet_orwii_fuel_transactions').get().liters, 20);
});

test('source errors and malformed 2xx responses keep the same day and null counts, never a successful zero', async () => {
  for (const bad of [() => new Response('synthetic-password', { status: 503 }), () => Response.json({ incomplete: true }),
    () => Response.json({ success: false, items: [] }), () => Response.json({ error: 'synthetic-password', items: [] })]) {
    const { env, addRecent, audit } = fixture(); addRecent();
    await source([], async () => {
      const result = await runOrwiiHistoryReview(env, options());
      assert.equal(result.status, 'error');
      assert.equal(result.sourceCount, null); assert.equal(result.storedCount, null);
      assert.equal(storedState(audit).next_day, DAY);
      assert.equal(storedState(audit).last_checked_at, null);
      assert.ok(!JSON.stringify(result).includes('synthetic-password'));
      const status = await readOrwiiHistoryReviewStatus(env, AT);
      assert.equal(status.status, 'error'); assert.equal(status.stale, true);
    }, url => url.pathname === '/getRefuellings' ? bad() : null);
    addRecent('recent-2');
    await source([], async () => {
      const retried = await runOrwiiHistoryReview(env, options('recent-2'));
      assert.equal(retried.day, DAY); assert.equal(retried.status, 'matched');
      assert.equal(retried.sourceCount, 0); assert.equal(retried.storedCount, 0);
    });
  }
});

test('source request/byte bounds and archive row bounds fail explicitly without advancing', async () => {
  const { env, addRecent, audit } = fixture(); addRecent();
  await source([], async calls => {
    const result = await runOrwiiHistoryReview(env, options());
    assert.equal(result.status, 'error');
    assert.equal(result.errorCode, 'orwii_window_budget_exceeded');
    assert.equal(calls.length, 14);
    assert.equal(storedState(audit).next_day, DAY);
  }, url => url.pathname === '/getFillingStations' ? Response.json(Array.from({ length: 13 }, (_, index) => ({ id: `synthetic-station-${index}` }))) : null);
  const partial = fixture(); partial.addRecent();
  await source([], async calls => {
    const result = await runOrwiiHistoryReview(partial.env, options());
    assert.equal(result.status, 'error'); assert.equal(result.errorCode, 'orwii_stations_incomplete');
    assert.equal(result.sourceCount, null); assert.equal(calls.length, 2);
    assert.equal(storedState(partial.audit).next_day, DAY);
  }, url => url.pathname === '/getFillingStations' ? Response.json({ items: [{ id: 'synthetic-station' }], totalCount: 2 }) : null);
  const large = fixture(); large.addRecent();
  await source([], async () => {
    const result = await runOrwiiHistoryReview(large.env, options());
    assert.equal(result.status, 'error'); assert.equal(result.errorCode, 'orwii_history_review_budget_exceeded');
    assert.equal(storedState(large.audit).next_day, DAY);
  }, url => url.pathname === '/getRefuellings' ? new Response('x'.repeat(2 * 1024 * 1024 + 1)) : null);
  const many = fixture(); many.addRecent();
  for (let index = 0; index < 2001; index++) many.insert(sourceRow(`synthetic-${index}`));
  await source([], async () => {
    const result = await runOrwiiHistoryReview(many.env, options());
    assert.equal(result.status, 'error'); assert.equal(result.errorCode, 'orwii_history_review_row_limit');
    assert.equal(storedState(many.audit).next_day, DAY);
  });
});

test('lost claim/final commit replies are read back without duplicate runs or an extra source call', async () => {
  const { env, addRecent, audit } = fixture(); addRecent();
  audit.loseReplies = new Set(['claim', 'finish']);
  await source([], async calls => {
    const result = await runOrwiiHistoryReview(env, options());
    assert.equal(result.status, 'matched'); assert.equal(result.commitReadback, true);
    assert.equal(storedState(audit).next_day, '2026-12-10');
    const replay = await runOrwiiHistoryReview(env, options());
    assert.equal(replay.replayed, true); assert.equal(calls.length, 3);
    assert.equal(audit.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_orwii_history_review_runs').get().n, 1);
  });
});

test('an active lease prevents overlap, and an expired owner cannot advance another run checkpoint', async () => {
  const { env, addRecent, audit } = fixture(); addRecent(); addRecent('recent-2'); addRecent('recent-3');
  let release, entered, refuellings = 0;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  await source([], async () => {
    const first = runOrwiiHistoryReview(env, options());
    await waiting;
    const concurrent = await runOrwiiHistoryReview(env, options('recent-2'));
    assert.equal(concurrent.reason, 'orwii_history_review_busy');
    assert.equal(refuellings, 1);
    const later = new Date(+AT + 6 * 60000);
    assert.equal((await readOrwiiHistoryReviewStatus(env, later)).status, 'stalled');
    const recovered = await runOrwiiHistoryReview(env, options('recent-3', later));
    assert.equal(recovered.status, 'matched'); assert.equal(recovered.day, DAY);
    release(Response.json([]));
    const stale = await first;
    assert.equal(stale.status, 'unavailable');
    assert.equal(storedState(audit).next_day, '2026-12-10');
    const rows = audit.sqlite.prepare('SELECT status FROM fleet_orwii_history_review_runs ORDER BY started_at').all();
    assert.deepEqual(rows.map(row => row.status), ['abandoned', 'matched']);
  }, url => {
    if (url.pathname !== '/getRefuellings') return null;
    refuellings++;
    if (refuellings === 1) { entered(); return blocked; }
    return null;
  });
});

test('checkpoint write failure rolls back the result receipt; schema/config changes do not silently reset history', async () => {
  const { env, addRecent, audit } = fixture(); addRecent();
  audit.sqlite.exec(`CREATE TRIGGER synthetic_checkpoint_failure BEFORE UPDATE ON fleet_orwii_history_review_state
    WHEN NEW.lease_run_id IS NULL AND OLD.lease_run_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic checkpoint failure'); END;`);
  await source([], async () => {
    const result = await runOrwiiHistoryReview(env, options());
    assert.equal(result.status, 'unavailable');
    assert.equal(storedState(audit).next_day, DAY);
    assert.equal(audit.sqlite.prepare('SELECT status FROM fleet_orwii_history_review_runs').get().status, 'running');
  });
  const missing = fixture({ migration: false }); missing.addRecent();
  await source([], async calls => {
    const result = await runOrwiiHistoryReview(missing.env, options());
    assert.equal(result.reason, 'orwii_history_review_schema_missing');
    assert.equal(calls.length, 0);
    assert.equal((await readOrwiiHistoryReviewStatus(missing.env, AT)).status, 'unavailable');
  });
  const changed = fixture(); changed.addRecent();
  await source([], async calls => {
    await runOrwiiHistoryReview(changed.env, options()); changed.addRecent('recent-2');
    const result = await runOrwiiHistoryReview({ ...changed.env, ORWII_HISTORY_REVIEW_FROM: '2026-12-08' }, options('recent-2'));
    assert.equal(result.reason, 'orwii_history_review_config_changed'); assert.equal(calls.length, 3);
    assert.equal(storedState(changed.audit).history_from, DAY);
  });
});

test('hourly orchestration completes recent first; errors/recovery/unknown crons never start a historical review', async () => {
  const order = [], logs = [];
  const sync = async () => { order.push('recent'); return { status: 'completed', runId: 'recent-test' }; };
  const review = async (_env, input) => { order.push('history'); assert.equal(input.recentRunId, 'recent-test'); return { status: 'changed', day: DAY, changedCount: 1, personName: 'never-log-this' }; };
  const log = (...args) => logs.push(args);
  await executeOrwiiScheduled({ cron: '17 * * * *' }, {}, { sync, review, log });
  assert.deepEqual(order, ['recent', 'history']);
  assert.ok(!JSON.stringify(logs).includes('never-log-this'));
  let reviews = 0;
  for (const cron of ['*/5 * * * *', '* * * * *']) await executeOrwiiScheduled({ cron }, { ORWII_RECOVERY_MODE: 'enabled' }, { sync, review: async () => { reviews++; }, log });
  assert.equal(reviews, 0);
  await executeOrwiiScheduled({ cron: '17 * * * *' }, {}, { sync: async () => ({ status: 'skipped' }), review: async () => { reviews++; }, log });
  await assert.rejects(() => executeOrwiiScheduled({ cron: '17 * * * *' }, {}, { sync: async () => { throw new Error('synthetic recent failure'); }, review: async () => { reviews++; }, log }));
  assert.equal(reviews, 0);
});
