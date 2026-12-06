import { json, requireUserPermission } from '../../../_lib/auth.js';
import { getReceivablesVistosReconciliation, runReceivablesVistosReconciliation, ReceivablesReconciliationError } from '../../../_lib/receivables-vistos-reconciliation.js';

function errorResponse(error) {
  const known = error instanceof ReceivablesReconciliationError;
  return json({ error: known ? error.message : 'Kontrola faktur se nyní nezdařila.',
    code: /^[a-z0-9_]+$/.test(error?.code || '') ? error.code : 'receivables_reconciliation_unavailable',
    ...(error?.restartRequired ? { restartRequired: true } : {}) }, known ? error.status : 503);
}
export async function onRequestGet({ request, env }) {
  const auth = await requireUserPermission(env, request, 'receivables', 'manage');
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  try { return json(await getReceivablesVistosReconciliation(env, { section: url.searchParams.get('section'), batchId: url.searchParams.get('batchId') })); }
  catch (error) { return errorResponse(error); }
}
export async function onRequestPost({ request, env }) {
  const auth = await requireUserPermission(env, request, 'receivables', 'manage');
  if (auth.response) return auth.response;
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Neplatný JSON požadavku.', code: 'invalid_json' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Neplatný požadavek.', code: 'invalid_request' }, 400);
  try {
    return json(await runReceivablesVistosReconciliation(env, { action: body.action, batchId: body.batchId, requestId: body.requestId,
      pageSize: body.pageSize, detailLimit: body.detailLimit, stepsPerRun: body.stepsPerRun,
      createdByUserId: auth.user?.id, triggeredBy: 'receivables-reconciliation' }));
  } catch (error) { return errorResponse(error); }
}
