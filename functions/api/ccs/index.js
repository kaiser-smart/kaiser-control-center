import { json, requireUserPermission, requireAdmin } from '../../_lib/auth.js';
import { ccsStatus, enqueueCcs, ccsError } from '../../_lib/ccs-store.js';
import { ccsReport, ccsDetail, ccsOptions, ccsCsv, ccsCorrectionPreview, resolveCcsObservation, saveCcsCardAssignment } from '../../_lib/ccs-report.js';
import { enqueueCcsRevision } from '../../_lib/ccs-revisions.js';
const safeErrors = new Set(['ccs_invalid_query','ccs_not_found','ccs_resolution_evidence_required','ccs_resolution_conflict','ccs_vehicle_not_found','ccs_driver_not_found','ccs_duplicate_target_invalid','ccs_assignment_overlap','ccs_invalid_interval','ccs_export_limit','ccs_sum_overflow','ccs_source_contract_invalid','ccs_correction_requires_replacement','ccs_correction_target_invalid','ccs_correction_request_invalid','ccs_correction_candidates_limit','ccs_revision_request_invalid','ccs_revision_conflict','ccs_revision_not_completed']);
const errorMessages = {
  ccs_correction_requires_replacement: 'Oprava stejného nákupu se musí potvrdit jako nahrazení původního řádku, aby se náklady nezapočítaly dvakrát.',
  ccs_correction_target_invalid: 'Vybraný původní řádek není doložený jako stejný nákup. Obnovte náhled opravy.',
  ccs_correction_candidates_limit: 'Pro tento podklad je příliš mnoho kandidátů. Vyberte konkrétní původní transakci.',
  ccs_revision_conflict: 'Uzavřený měsíc se mezitím změnil nebo už čeká na jinou revizi. Obnovte stav importů.',
  ccs_revision_not_completed: 'Revizi lze vyžádat pouze pro již dokončený celý měsíc.'
};
function failure(error) {
  if (['ccs_forbidden', 'fuel_identity_forbidden'].includes(error.code)) return json({ error: 'Nemáte oprávnění k této změně.', code: error.code }, 403);
  // An unconfigured account is an integration prerequisite, not evidence that
  // D1 is unavailable. Preserve the same reason exposed by the status view.
  if (error.code === 'ccs_account_not_configured') {
    return json({ error: 'Účet CCS není nakonfigurovaný. Dokončete připojení účtu CCS.', code: error.code, storageReady: false, setupReason: error.code }, 409);
  }
  const code = safeErrors.has(error.code) ? error.code : 'ccs_storage_unavailable';
  return json({ error: errorMessages[code] || (code === 'ccs_storage_unavailable' ? 'Úložiště CCS není připravené nebo dostupné.' : 'Požadavek CCS nelze dokončit. Obnovte údaje a zkontrolujte zadání.'), code }, code === 'ccs_not_found' ? 404 : code === 'ccs_storage_unavailable' ? 503 : 409);
}
export async function onRequestGet({ request, env }) {
  const params = new URL(request.url).searchParams, view = params.get('view') || 'report';
  const { user, response } = await requireUserPermission(env, request, 'ccs-fuel', view === 'csv' ? 'export' : 'view');
  if (response) return response;
  try {
    if (view === 'status') return json(await ccsStatus(env));
    if (view === 'detail') return json(await ccsDetail(env, params.get('id') || '', user));
    if (view === 'correction') return json(await ccsCorrectionPreview(env, params.get('id') || '', params.get('targetId') || '', user));
    if (view === 'options') return json(await ccsOptions(env, user));
    if (view === 'csv') return new Response(await ccsCsv(env, params, user), { headers: { 'Content-Type':'text/csv; charset=utf-8', 'Content-Disposition':'attachment; filename="tankovani-ccs.csv"', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' } });
    if (view !== 'report') return json({ error: 'Neznámý přehled.' }, 400);
    return json(await ccsReport(env, params, user));
  } catch (e) { return failure(e); }
}
export async function onRequestPost({ request, env }) {
  const { user, response } = await requireAdmin(env, request);
  if (response) return response;
  if (request.headers.get('Origin') !== new URL(request.url).origin || !request.headers.get('Content-Type')?.startsWith('application/json')) return json({ error: 'Neplatný původ požadavku.' }, 403);
  try {
    const reader = request.body?.getReader(); if (!reader) throw ccsError('ccs_invalid_query');
    let size = 0; const chunks = [];
    for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.length; if (size > 8192) { await reader.cancel(); return json({ error:'Příliš velký požadavek.' }, 413); } chunks.push(next.value); }
    const bytes = new Uint8Array(size); let off = 0; for (const chunk of chunks) { bytes.set(chunk, off); off += chunk.length; }
    let input; try { input = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json({ error:'Neplatné zadání.' }, 400); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw ccsError('ccs_invalid_query');
    // Only the dedicated scheduled Worker owns source credentials and a browser.
    // A Pages request persists the same monthly job; it never starts a second
    // acquisition in the short HTTP lifetime or needs a copy of the secrets.
    if (input.action === 'sync') return json(await enqueueCcs(env, { actor: user.id }), 202);
    if (input.action === 'revise_period') return json(await enqueueCcsRevision(env, input, user.id), 202);
    if (input.action === 'card_assignment') return json(await saveCcsCardAssignment(env, input, user.id));
    return json(await resolveCcsObservation(env, input, user));
  } catch (e) { return failure(e); }
}
