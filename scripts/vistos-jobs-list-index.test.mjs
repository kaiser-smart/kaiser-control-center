import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {listJobs} from '../functions/_lib/vistos-jobs-api.js';

const migration=readFileSync(new URL('../migrations/modular/archive/20261205_vistos_job_list_cover.sql',import.meta.url),'utf8');
const index='idx_vistos_job_list_cover';
const dayQuery='period=custom&from=2026-12-05&to=2026-12-05';

// Use the same migrations as the existing jobs fixture, and capture SQL from
// listJobs itself so the plan assertions follow the production predicates.
function fixture(calendar=false,database=':memory:',afterQuery=()=>{}){
  const sqlite=new DatabaseSync(database),queries=[];
  sqlite.exec('CREATE TABLE vehicle_tracking_gps_points(id TEXT PRIMARY KEY);');
  for(const name of ['archive/0003_vistos_jobs_payments.sql','core/0006_vistos_integration_controls.sql','audit/0005_vistos_jobs_payments_audit.sql','archive/20261205_vistos_job_parent_queue_cover.sql']){
    sqlite.exec(readFileSync(new URL('../migrations/modular/'+name,import.meta.url),'utf8'));
  }
  const contract={entities:{ServiceList:calendar?{plannedField:'DateStart',plannedEndField:'DateEnd',plannedDateRange:true,verifiedFields:['DateStart','DateEnd'],statusField:'Status_FK',statusMap:{'14521':'planned','14525':'invoiced'},verifiedReferenceLabels:{Status_FK:{'14521':'Plánovaná','14525':'Vyfakturovaná'}}}:{plannedField:'Planned',verifiedFields:['Planned']}}};
  sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES(?,?,?,?,?)').run('test','fixture',JSON.stringify(contract),'fixture','2026-12-05');
  const columns=['id','installation','entity','source_id','company_id','number','customer','place','planned_day','planned_start','planned_end','status','driver_id','vehicle_ids_json','unassigned','needs_review','fields_json','fingerprint','received_at','mapping_version'];
  const statement=sqlite.prepare(`INSERT INTO vistos_source_records(${columns}) VALUES(${columns.map(()=>'?')})`);
  const add=values=>{
    const row={installation:'test',entity:'ServiceList',company_id:'1',number:values.id,source_id:values.id,customer:'Acme',place:'Alpha',planned_day:null,planned_start:null,planned_end:null,status:'planned',driver_id:'d1',vehicle_ids_json:'["v1"]',unassigned:0,needs_review:0,fields_json:'{}',fingerprint:'f'.repeat(64),received_at:'2026-12-05T12:00:00Z',mapping_version:'fixture',...values};
    statement.run(...columns.map(column=>row[column]));
  };
  sqlite.exec('BEGIN');
  // Most incident headers have no date; include a second company so plans and
  // results cannot accidentally rely on the whole table being in one scope.
  for(let i=0;i<1200;i++)add({id:'unknown-'+String(i).padStart(4,'0'),company_id:i%4===0?'2':'1'});
  add({id:'day',planned_day:'2026-12-05',needs_review:1});
  add({id:'start',planned_start:'2026-12-05T12:00:00.000Z',planned_end:'2026-12-05T13:00:00.000Z',status:'in_progress'});
  add({id:'overlap',planned_start:'2026-12-04T22:00:00.000Z',planned_end:'2026-12-04T23:30:00.000Z',unassigned:1});
  add({id:'at-from',planned_start:'2026-12-04T23:00:00.000Z'});
  add({id:'at-to',planned_start:'2026-12-05T23:00:00.000Z'});
  add({id:'ends-at-from',planned_start:'2026-12-04T22:00:00.000Z',planned_end:'2026-12-04T23:00:00.000Z'});
  add({id:'earlier-no-end',planned_start:'2026-12-04T22:00:00.000Z'});
  add({id:'day-wins',planned_day:'2026-12-05',planned_start:'2026-12-07T12:00:00.000Z'});
  add({id:'start-wins',planned_day:'2026-12-04',planned_start:'2026-12-05T14:00:00.000Z'});
  add({id:'company-two',company_id:'2',planned_day:'2026-12-05'});
  add({id:'foreign',installation:'other',planned_day:'2026-12-05'});
  add({id:'item',entity:'ServiceListItem',planned_day:'2026-12-05'});
  sqlite.exec('COMMIT');
  const db={prepare(sql){let values=[];return {
    bind(...args){values=args;return this;},
    async first(){queries.push({sql,values});const result=sqlite.prepare(sql).get(...values)||null;afterQuery(sql);return result;},
    async all(){queries.push({sql,values});const result={results:sqlite.prepare(sql).all(...values)};afterQuery(sql);return result;}
  };},async batch(statements){sqlite.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.all());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  return {sqlite,queries,add,async list(query=dayQuery,companies=['1']){
    queries.length=0;
    return listJobs({db,installation:'test',companies,rights:{}},new URL('https://fixture.invalid/api/jobs?'+query));
  }};
}

test('jobs list index preserves interval edges, unknown-date counts, paging and company isolation',async()=>{
  const f=fixture();
  try{
    const scenarios=[
      [dayQuery],
      [dayQuery+'&status=in_progress'],
      [dayQuery+'&quality=unassigned'],
      [dayQuery+'&quality=unknown_date'],
      [dayQuery+'&q=Alpha&driver=d1&customer=Acme&vehicle=v1'],
      [dayQuery+'&sort=number'],
      ['period=all&quality=unknown_date&pageSize=25&page=2'],
      [dayQuery,['1','2']],
    ];
    const before=[];
    for(const args of scenarios)before.push(await f.list(...args));
    assert.deepEqual(before[0].rows.map(row=>row.id).sort(),['at-from','day','day-wins','overlap','start','start-wins']);
    assert.deepEqual({...before[0].stats},{total:6,inProgress:1,unassigned:1,review:1,unknownDate:900});
    assert.equal(before[3].rows.length,0);
    assert.equal(before[3].stats.unknownDate,900);
    assert.equal(before[6].rows.length,25);
    assert.equal(before[7].stats.total,7);
    assert.equal(before[7].stats.unknownDate,1200);
    const rowCount=f.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').get().n;
    f.sqlite.exec(migration);
    f.sqlite.exec(migration); // Safe to apply again in an isolated target.
    for(const [i,args]of scenarios.entries())assert.deepEqual(await f.list(...args),before[i],JSON.stringify(args));
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').get().n,rowCount);
    assert.match(f.sqlite.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(index).sql,/WHERE entity = 'ServiceList'/);
  }finally{f.sqlite.close();}
});

test('actual default list SQL covers aggregates and dates without table scans or a sort',async()=>{
  const f=fixture();
  try{
    await f.list();
    const baseline=f.queries.filter(q=>q.sql.includes('FROM vistos_source_records WHERE'));
    const baselinePlans=baseline.map(q=>f.sqlite.prepare('EXPLAIN QUERY PLAN '+q.sql).all(...q.values));
    assert.ok(baselinePlans[2].some(row=>row.detail.includes('TEMP B-TREE')));
    f.sqlite.exec(migration);
    // Both fresh targets and targets with planner statistics must benefit.
    for(const analyzed of [false,true]){
      if(analyzed)f.sqlite.exec('ANALYZE');
      for(const query of [dayQuery,dayQuery+'&status=in_progress',dayQuery+'&quality=unassigned','period=all']){
        await f.list(query);
        const actual=f.queries.filter(q=>q.sql.includes('FROM vistos_source_records WHERE'));
        for(const q of actual){
          const plan=f.sqlite.prepare('EXPLAIN QUERY PLAN '+q.sql).all(...q.values);
          const aggregate=!q.sql.startsWith('SELECT *');
          assert.ok(plan.some(row=>row.detail.includes((aggregate?'COVERING INDEX ':'INDEX ')+index)),JSON.stringify({query,analyzed,plan}));
          assert.ok(!plan.some(row=>row.detail.includes('TEMP B-TREE')),JSON.stringify(plan));
          const tableRoot=f.sqlite.prepare("SELECT rootpage FROM sqlite_master WHERE name='vistos_source_records'").get().rootpage;
          const instructions=f.sqlite.prepare('EXPLAIN '+q.sql).all(...q.values);
          const tableCursors=new Set(instructions.filter(op=>op.opcode==='OpenRead'&&op.p2===tableRoot).map(op=>op.p1));
          if(aggregate)assert.equal(tableCursors.size,0,'Aggregate must not open the payload table');
          else{
            const dateColumns=new Set(f.sqlite.prepare('PRAGMA table_info(vistos_source_records)').all().filter(col=>['planned_day','planned_start','planned_end'].includes(col.name)).map(col=>col.cid));
            assert.ok(!instructions.some(op=>op.opcode==='Column'&&tableCursors.has(op.p1)&&dateColumns.has(op.p2)),'Date filtering must read the index rather than every payload row');
          }
        }
      }
    }
  }finally{f.sqlite.close();}
});

test('calendar planning includes both ends, overlaps and isolates companies',async()=>{
 const f=fixture(true);
 try{
  f.sqlite.exec('DELETE FROM vistos_source_records');
  f.add({id:'one-day',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  f.add({id:'range',planned_day:'2026-12-04',planned_start:'2026-12-04',planned_end:'2026-12-06'});
  f.add({id:'ends-today',planned_day:'2026-12-01',planned_start:'2026-12-01',planned_end:'2026-12-05'});
  f.add({id:'tomorrow',planned_day:'2026-12-06',planned_start:'2026-12-06',planned_end:'2026-12-06'});
  f.add({id:'yesterday',planned_day:'2026-12-04',planned_start:'2026-12-04',planned_end:'2026-12-04'});
  f.add({id:'unknown'});
  f.add({id:'other-company',company_id:'2',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  const data=await f.list(dayQuery);
  assert.deepEqual(data.rows.map(r=>r.id).sort(),['ends-today','one-day','range']);
  assert.ok(data.rows.every(r=>r.plannedDateRange));
  assert.equal(data.stats.unknownDate,1);
  assert.equal((await f.list(dayQuery+'&q=Alpha&driver=d1&vehicle=v1')).stats.total,3);
  assert.equal((await f.list('period=custom&from=2026-12-06&to=2026-12-07')).stats.total,2);
 }finally{f.sqlite.close();}
});

test('verified source status choices and filtering share stored status values',async()=>{
 const f=fixture(true);
 try{
  f.sqlite.exec('DELETE FROM vistos_source_records');
  f.add({id:'planned-1',status:'planned',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  f.add({id:'invoiced-1',status:'invoiced',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  f.add({id:'other-firm',company_id:'2',status:'planned',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  const data=await f.list(dayQuery+'&status=planned');
  assert.deepEqual(data.rows.map(r=>r.id),['planned-1']);
  assert.deepEqual(data.sourceStatuses,[{value:'planned',label:'Plánovaná'},{value:'invoiced',label:'Vyfakturovaná'}]);
  assert.deepEqual((await f.list(dayQuery+'&status=invoiced')).rows.map(r=>r.id),['invoiced-1']);
 }finally{f.sqlite.close();}
});

const calendarMigration=readFileSync(new URL('../migrations/modular/archive/20261213_vistos_job_calendar_cover.sql',import.meta.url),'utf8');
test('calendar index covers actual aggregates and preserves periods, filters and company scope',async()=>{
 const f=fixture(true);
 try{
  f.sqlite.exec('DELETE FROM vistos_source_records');
  f.sqlite.exec(migration);
  f.sqlite.exec('BEGIN');
  for(let i=0;i<12000;i++)f.add({id:'past-'+i,company_id:i%4===0?'2':'1',planned_day:'2025-01-01',planned_start:'2025-01-01',planned_end:'2025-01-02'});
  f.add({id:'today',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05',needs_review:1});
  f.add({id:'interval',planned_day:'2026-12-01',planned_start:'2026-12-01',planned_end:'2026-12-10',unassigned:1});
  f.add({id:'tomorrow',planned_day:'2026-12-06',planned_start:'2026-12-06',planned_end:'2026-12-06',status:'invoiced'});
  f.add({id:'unknown'});
  f.add({id:'other-company',company_id:'2',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  f.add({id:'other-installation',installation:'other',planned_day:'2026-12-05',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  f.sqlite.exec('COMMIT');
  const scenarios=[[dayQuery],[dayQuery+'&status=planned'],[dayQuery+'&quality=unassigned'],[dayQuery+'&quality=unknown_date'],[dayQuery+'&q=Alpha&driver=d1&vehicle=v1'],[dayQuery,['1','2']],['period=custom&from=2026-12-06&to=2026-12-07'],['period=all&pageSize=25&page=2']];
  const before=[];
  for(const args of scenarios)before.push(await f.list(...args));
  assert.deepEqual(before[0].rows.map(r=>r.id).sort(),['interval','today']);
  assert.equal(before[0].stats.unknownDate,1);
  const originalCount=f.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n;
  f.sqlite.exec(calendarMigration);
  f.sqlite.exec(calendarMigration);
  for(const [i,args]of scenarios.entries())assert.deepEqual(await f.list(...args),before[i],JSON.stringify(args));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,originalCount);
  for(const analyzed of [false,true]){
   if(analyzed)f.sqlite.exec('ANALYZE');
   for(const query of [dayQuery,dayQuery+'&status=planned',dayQuery+'&quality=unassigned']){
    await f.list(query);
    const aggregate=f.queries.find(q=>q.sql.includes("SUM(status="));
    assert.ok(aggregate,'Capture the actual production aggregate');
    const plan=f.sqlite.prepare('EXPLAIN QUERY PLAN '+aggregate.sql).all(...aggregate.values);
    assert.ok(plan.some(r=>r.detail.includes('COVERING INDEX idx_vistos_job_calendar_cover')&&r.detail.includes('planned_end>?')),JSON.stringify({analyzed,query,plan}));
    const tableRoot=f.sqlite.prepare("SELECT rootpage FROM sqlite_master WHERE name='vistos_source_records'").get().rootpage;
    const bytecode=f.sqlite.prepare('EXPLAIN '+aggregate.sql).all(...aggregate.values);
    assert.ok(!bytecode.some(op=>op.opcode==='OpenRead'&&op.p2===tableRoot),'Date stats must not open the payload table');
   }
  }
 }finally{f.sqlite.close();}
});

test('list count and page share one snapshot while another connection imports a job',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'vistos-snapshot-')),database=join(directory,'source.sqlite');
 let writer,written=false;
 const f=fixture(true,database,sql=>{
  if(!writer||written||!sql.includes("SUM(status="))return;
  written=true;
  writer.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,number,planned_start,planned_end,fields_json,fingerprint,received_at,mapping_version) VALUES('arrival','test','ServiceList','arrival','1','ARRIVAL','2026-12-05','2026-12-05','{}','fp','2026-12-05','test')").run();
 });
 try{
  f.sqlite.exec('DELETE FROM vistos_source_records; PRAGMA journal_mode=WAL;');
  f.add({id:'existing',planned_start:'2026-12-05',planned_end:'2026-12-05'});
  writer=new DatabaseSync(database);
  const snapshot=await f.list(dayQuery);
  assert.ok(written,'Concurrent import committed between the count and page queries');
  assert.equal(snapshot.stats.total,1);
  assert.deepEqual(snapshot.rows.map(r=>r.id),['existing']);
  const next=await f.list(dayQuery);
  assert.equal(next.stats.total,2);
  assert.deepEqual(next.rows.map(r=>r.id).sort(),['arrival','existing']);
 }finally{writer?.close();f.sqlite.close();rmSync(directory,{recursive:true,force:true});}
});
