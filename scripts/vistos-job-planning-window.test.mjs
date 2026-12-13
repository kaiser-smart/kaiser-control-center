import assert from 'node:assert/strict';
import {test} from 'node:test';
import {praguePlanningDay,plannedJobsWindow,plannedJobsFilter,plannedJobsEnabled,plannedJobsDue,plannedJobMatches} from '../functions/_lib/vistos-job-planning-window.js';
import {jobAuditFilter} from '../functions/_lib/vistos-read-audit.js';
const rules={plannedFilterVerified:true,plannedDateRange:true,plannedField:'DateStart',plannedEndField:'DateEnd',verifiedFields:['DateStart','DateEnd'],detailOnImport:true,detailVerified:true};
test('current planning follows Prague dates and freezes a conservative native wall-clock window',()=>{
 assert.equal(praguePlanningDay('2026-03-29T22:30:00Z'),'2026-03-30');
 assert.equal(praguePlanningDay('2026-12-31T23:30:00Z'),'2027-01-01');
 assert.deepEqual(plannedJobsWindow('2026-12-13'),{from:'2026-12-12T00:00:00',to:'2026-12-14T00:00:00'});
 assert.deepEqual(plannedJobsWindow('2028-03-01'),{from:'2028-02-29T00:00:00',to:'2028-03-02T00:00:00'});
 for(const day of ['2026-02-30','2026-1-01','','2026-12-13T00:00:00'])assert.throws(()=>plannedJobsWindow(day));
});
test('planning eligibility needs verified calendar fields and details; completion is due again on the next Prague day',()=>{
 assert.equal(plannedJobsEnabled(rules),true);
 for(const patch of [{plannedFilterVerified:false},{plannedField:'DateOfRealization'},{verifiedFields:['DateStart']},{detailVerified:false},{plannedDateRange:false}])assert.equal(plannedJobsEnabled({...rules,...patch}),false);
 const cp={status:'compared',window_from:'2026-12-12T00:00:00',window_to:'2026-12-14T00:00:00'};
 assert.equal(plannedJobsDue(cp,'2026-12-13'),false);
 assert.equal(plannedJobsDue(cp,'2026-12-14'),true);
 assert.equal(plannedJobsDue({...cp,status:'partial'},'2026-12-13'),true);
});
test('provider supersets admit inclusive boundary instants and reject ignored filters or malformed dates',()=>{
 const window=plannedJobsWindow('2026-12-13');
 const row={DateStart:'2026-12-02T10:00:00',DateEnd:'2026-12-18T10:00:00'};
 assert.equal(plannedJobMatches(row,window),true);
 assert.equal(plannedJobMatches({...row,DateStart:'2026-12-14T00:00:00.000'},window),true);
 assert.equal(plannedJobMatches({...row,DateStart:'2026-12-14T00:00:00.0001'},window),false);
 assert.equal(plannedJobMatches({...row,DateEnd:'2026-12-12T00:00:00'},window),true);
 for(const patch of [{DateStart:'2026-12-15T00:00:00'},{DateEnd:'2026-12-11T23:59:59'},{DateStart:null},{DateEnd:'2026-02-30T00:00:00'},{DateStart:'2026-12-13T00:00:00Z'}])assert.equal(plannedJobMatches({...row,...patch},window),false);
});
test('native planning audit exposes only a reviewed bounded filter and rejects mixed modes',()=>{
 const expected={DateStart_To:'2026-12-14T00:00:00',DateEnd_From:'2026-12-12T00:00:00'};
 assert.deepEqual(plannedJobsFilter(plannedJobsWindow('2026-12-13')),expected);
 assert.deepEqual(jobAuditFilter({entity:'ServiceList',planningDay:'2026-12-13'}),expected);
 for(const patch of [{entity:'ServiceListItem'},{parentId:'1'},{modifiedFrom:'2026-12-01T00:00:00'}])assert.throws(()=>jobAuditFilter({entity:'ServiceList',planningDay:'2026-12-13',...patch}));
});
