import assert from 'node:assert/strict';
import {test} from 'node:test';
import {recentJobsRefreshEnabled,recentJobsRefreshDue,recentJobsRefreshWindow,recentJobsConfirmedThrough} from '../functions/_lib/vistos-job-refresh-window.js';
const rules={recentRefreshVerified:true,priorityFilterVerified:true,detailOnImport:true,detailVerified:true,recentRefreshFrom:'2026-12-12T00:00:00'};
test('refresh is opt-in and uses the verified native filter with full detail checks',()=>{
 assert.equal(recentJobsRefreshEnabled(rules),true);
 for(const key of ['recentRefreshVerified','priorityFilterVerified','detailOnImport','detailVerified'])assert.equal(recentJobsRefreshEnabled({...rules,[key]:false}),false);
 assert.equal(recentJobsRefreshEnabled({}),false);
});
test('source wall-clock windows overlap without assuming a timezone, including DST and year changes',()=>{
 for(const now of ['2026-12-31T23:30:00Z','2027-03-28T01:30:00Z','2027-10-31T01:30:00Z']){
  const w=recentJobsRefreshWindow({...rules,recentRefreshFrom:'2026-12-01T00:00:00'},{confirmed_through:new Date(Date.parse(now)-3600000).toISOString().slice(0,19)},now);
  assert.equal(Date.parse(w.to+'Z')-Date.parse(now),86400000);
  assert.equal(Date.parse(now)-Date.parse(w.from+'Z'),49*3600000);
  assert.equal(recentJobsConfirmedThrough(w.to),now.slice(0,19));
 }
 const first=recentJobsRefreshWindow(rules,{},'2026-12-13T12:00:00Z');
 assert.deepEqual(first,{from:'2026-12-12T00:00:00',to:'2026-12-14T12:00:00'});
 const catchup=recentJobsRefreshWindow({...rules,recentRefreshFrom:'2026-01-01T00:00:00'},{},'2026-12-13T12:00:00Z');
 assert.equal(Date.parse(catchup.to+'Z')-Date.parse(catchup.from+'Z'),90*86400000);
 assert.equal(recentJobsConfirmedThrough(catchup.to),'2026-03-31T00:00:00');
 assert.throws(()=>recentJobsRefreshWindow({...rules,recentRefreshFrom:'2026-02-30T00:00:00'},{},'2026-12-13T12:00:00Z'));
 assert.throws(()=>recentJobsRefreshWindow(rules,{confirmed_through:'2027-01-01T00:00:00'},'2026-12-13T12:00:00Z'),/clock_reversed/);
});
test('refresh cadence resumes partial work immediately and gives history time between completed windows',()=>{
 const cp={status:'compared',last_success_at:'2026-12-13T12:00:00Z'};
 assert.equal(recentJobsRefreshDue(cp,'2026-12-13T12:14:59Z'),false);
 assert.equal(recentJobsRefreshDue(cp,'2026-12-13T12:15:00Z'),true);
 assert.equal(recentJobsRefreshDue({...cp,status:'partial'},'2026-12-13T12:01:00Z'),true);
 assert.equal(recentJobsRefreshDue(null,'2026-12-13T12:01:00Z'),true);
});
