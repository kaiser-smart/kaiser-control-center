import { json, requireAdmin } from '../../../_lib/auth.js';
import {
  getVistosArchiveMigrationStatus, beginVistosArchiveMigration,
  advanceVistosArchiveMigration, approveVistosArchiveCutover
} from '../../../_lib/vistos-archive-storage.js';

const errorResponse = error => json({ error: 'Migraci úložiště zakázek nelze dokončit.',
  code: /^[a-z0-9_]+$/.test(error.code || '') ? error.code : 'vistos_archive_migration_unavailable' }, error.status || 503);

export async function onRequestGet({ request, env }) {
  const auth = await requireAdmin(env, request); if (auth.response) return auth.response;
  try { return json({ migration: await getVistosArchiveMigrationStatus(env), storageMode: env.VISTOS_STORAGE_MODE || 'shared' }); }
  catch (error) { return errorResponse(error); }
}
export async function onRequestPost({ request, env }) {
  const auth = await requireAdmin(env, request); if (auth.response) return auth.response;
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ code: 'origin_forbidden' }, 403);
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return json({ code: 'invalid_content_type' }, 415);
  try {
    const text = await request.text();
    if (text.length > 4096) return json({ code: 'request_too_large' }, 413);
    let body; try { body = JSON.parse(text); } catch { return json({ code: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ code: 'invalid_json' }, 400);
    const migrationId = body.migrationId, expectedRevision = body.expectedRevision;
    // Time and the frozen-state checks are server-owned. Client timestamps
    // can never shorten the quiescence period.
    if (body.action === 'start') return json(await beginVistosArchiveMigration(env, { migrationId }));
    if (body.action === 'approve-cutover') return json(await approveVistosArchiveCutover(env, { migrationId, expectedRevision }));
    if (!['copy-page', 'verify-page'].includes(body.action)) return json({ code: 'vistos_archive_action_invalid' }, 400);
    const limit = body.limit ?? 1000, maxPages = body.maxPages ?? 1;
    // Ordinary pages cost at most 13 statements; an overflow page reserves 36,
    // including 16 chunk INSERTs and four bounded source reads. Keep 200
    // statements for authentication/connector/error work below the 900 ceiling.
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 50) return json({ code: 'vistos_archive_page_size_invalid' }, 400);
    const phase = body.action === 'copy-page' ? 'copy' : 'verify', started = Date.now();
    let revision = expectedRevision, state;
    const statementBudget = {used:0};
    for (let page = 0; page < maxPages; page++) {
      if (state && statementBudget.used+36 > 700) break;
      state = await advanceVistosArchiveMigration(env, { migrationId, expectedRevision: revision, phase, limit, statementBudget });
      revision = state.revision;
      if (Date.now() - started > 15000 || !['copying', 'verifying'].includes(state.phase)) break;
    }
    return json(state);
  } catch (error) { return errorResponse(error); }
}
