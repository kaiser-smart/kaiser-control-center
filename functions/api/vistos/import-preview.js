import { json, requireAdmin, requireUserPermission } from '../../_lib/auth.js';
import { authorizedIntegrationScope } from '../../_lib/vistos-integration-store.js';
import { readImportPreviewJson, previewVistosImport, importPreviewFailure } from '../../_lib/vistos-import-preview.js';

// This POST is a read-only analysis of a bounded decoded export, not an import.
export async function onRequestPost({ request, env }) {
  const admin = await requireAdmin(env, request);
  if (admin.response) return admin.response;
  for (const [module, action] of [['vistos', 'view'], ['integrations', 'manage']]) {
    const permission = await requireUserPermission(env, request, module, action);
    if (permission.response) return permission.response;
  }
  try {
    const payload = await readImportPreviewJson(request);
    const scope = await authorizedIntegrationScope(env, admin.user);
    return json(await previewVistosImport(env, scope, payload));
  } catch (error) {
    const failure = importPreviewFailure(error);
    return json(failure.body, failure.status, failure.status === 429 ? { 'Retry-After': '60' } : {});
  }
}
