import assert from 'node:assert/strict';
import {test} from 'node:test';
import {getVistosJobReadSession} from '../functions/_lib/vistos-job-read-session.js';
const environment=()=>({VISTOS_API_BASE_URL:'https://fixture.invalid/one',VISTOS_API_USERNAME:'reader',vistosJobReadSessions:new Map()});
test('job batches share one login and retain refreshed cookies on the same session object',async()=>{
 const env=environment();let logins=0;
 const login=async()=>{logins++;return {cookieHeader:'initial'};};
 const first=await getVistosJobReadSession(env,'one',{login});
 first.cookieHeader='refreshed';
 const second=await getVistosJobReadSession(env,'one',{login});
 assert.equal(logins,1);assert.equal(second,first);assert.equal(second.cookieHeader,'refreshed');
});
test('concurrent cache reads share login and a rejected login is never retained',async()=>{
 const env=environment();let logins=0,resolve;
 const login=()=>{logins++;return new Promise(r=>resolve=r);};
 const a=getVistosJobReadSession(env,'one',{login}),b=getVistosJobReadSession(env,'one',{login});
 assert.equal(logins,1);resolve({cookieHeader:'session'});assert.equal(await a,await b);
 env.vistosJobReadSessions.clear();
 const rejected=async()=>{throw Object.assign(Error('limited'),{code:'vistos_request_budget_exhausted'});};
 await assert.rejects(getVistosJobReadSession(env,'one',{login:rejected}),e=>e.code==='vistos_request_budget_exhausted');
 assert.equal(env.vistosJobReadSessions.size,0);
 assert.equal((await getVistosJobReadSession(env,'one',{login:async()=>({cookieHeader:'retry'})})).cookieHeader,'retry');
});
test('installation, connector address and user remain isolated; a new run gets a new login',async()=>{
 const env=environment();let logins=0;
 const login=async()=>({cookieHeader:'session-'+(++logins)});
 const one=await getVistosJobReadSession(env,'one',{login});
 for(const [scoped,id]of [[env,'two'],[{...env,VISTOS_API_BASE_URL:'https://fixture.invalid/two'},'one'],[{...env,VISTOS_API_USERNAME:'other'},'one'],[{...env,vistosJobReadSessions:new Map()},'one']])
   assert.notEqual(await getVistosJobReadSession(scoped,id,{login}),one);
 assert.equal(logins,5);
});
test('calls outside the jobs run retain independent login behavior',async()=>{
 let logins=0;const login=async()=>({cookieHeader:'session-'+(++logins)});
 assert.notEqual(await getVistosJobReadSession({},'one',{login}),await getVistosJobReadSession({},'one',{login}));
 assert.equal(logins,2);
});
