import { runIsolatedVistosProtocolSuite } from '../lib/vistos-import-cloud-protocol.mjs';
export const TEST_SCOPE='kai-31-synthetic-only';
export async function runCloudProtocol(env) {
 if(env.TEST_SCOPE!==TEST_SCOPE||!env.RUN_ID?.startsWith('kai-31-'))throw Error('isolated_scope_required');
 const db=env.SYNTHETIC_D1.withSession('first-primary');
 const claim=await db.prepare("UPDATE isolated_protocol_control SET status='running',started_at=? WHERE id=? AND scope=? AND status='armed'").bind(new Date().toISOString(),env.RUN_ID,TEST_SCOPE).run();
 if(claim.meta?.changes!==1)return;
 try {
  const report=await runIsolatedVistosProtocolSuite({sessionFactory:()=>env.SYNTHETIC_D1.withSession('first-primary'),backend:'cloudflare-d1-worker-first-primary'});
  await db.prepare('UPDATE isolated_protocol_control SET status=?,finished_at=?,report_json=? WHERE id=? AND scope=?').bind(report.failed?'failed':'complete',report.finishedAt,JSON.stringify(report),env.RUN_ID,TEST_SCOPE).run();
 }catch {
  await db.prepare("UPDATE isolated_protocol_control SET status='failed',finished_at=?,report_json=? WHERE id=? AND scope=?").bind(new Date().toISOString(),JSON.stringify({code:'isolated_suite_unavailable'}),env.RUN_ID,TEST_SCOPE).run();
 }
}
export default {
 async scheduled(_controller,env,ctx){ctx.waitUntil(runCloudProtocol(env));},
 async fetch(){return new Response('Not found',{status:404});}
};
