import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plannedCalendarRange as range} from '../functions/_lib/vistos-planned-calendar.js';
test('same-day and inclusive multi-day planning preserve calendar dates',()=>{
 assert.deepEqual(range('2026-12-13T23:59:59','2026-12-13T00:00:00'),{from:'2026-12-13',to:'2026-12-13'});
 assert.deepEqual(range('2026-12-01','2026-12-31'),{from:'2026-12-01',to:'2026-12-31'});
 assert.deepEqual(range('2026-10-24T08:00:00','2026-10-26T17:00:00'),{from:'2026-10-24',to:'2026-10-26'});
 assert.deepEqual(range('2026-12-31','2027-01-02'),{from:'2026-12-31',to:'2027-01-02'});
});
test('missing, inverted and invalid source dates remain unknown',()=>{
 for(const [a,b]of [[null,'2026-12-13'],['2026-12-13',null],['2026-12-14','2026-12-13'],['2026-02-30','2026-03-01'],['2026-12-13Tgarbage','2026-12-13']])assert.equal(range(a,b),null);
});

import {normalizeSourceRecord} from '../functions/_lib/vistos-source-model.js';
test('normalization indexes start/end calendar days and ignores realization for planning',async()=>{
 const contract={companyIds:['1'],revision:'calendar-test',entities:{ServiceList:{companyField:'Issuer_FK',plannedField:'DateStart',plannedEndField:'DateEnd',plannedDateRange:true,verifiedFields:['Issuer_FK','DateStart','DateEnd']}}};
 const row=await normalizeSourceRecord({Id:1,Issuer_FK:1,DateStart:'2026-12-01T08:00:00',DateEnd:'2026-12-31T17:00:00',DateOfRealization:'2027-01-03'},{installation:'test',entity:'ServiceList',contract,kind:'detail'});
 assert.equal(row.planned_start,'2026-12-01');assert.equal(row.planned_end,'2026-12-31');assert.equal(row.planned_day,'2026-12-01');
 const bad=await normalizeSourceRecord({Id:2,Issuer_FK:1,DateStart:'2026-12-31T08:00:00',DateEnd:'2026-12-01T17:00:00',DateOfRealization:'2027-01-03'},{installation:'test',entity:'ServiceList',contract,kind:'detail'});
 assert.equal(bad.planned_start,null);assert.equal(bad.planned_end,null);assert.equal(bad.planned_day,null);
});
