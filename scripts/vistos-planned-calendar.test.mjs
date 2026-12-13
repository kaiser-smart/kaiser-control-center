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
