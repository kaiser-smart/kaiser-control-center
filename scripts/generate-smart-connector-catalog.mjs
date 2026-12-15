import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = 'functions/_lib/smart-connector-catalog.generated.js';
const METHOD_NAMES = { Get: 'GET', Post: 'POST', Put: 'PUT', Patch: 'PATCH', Delete: 'DELETE', Head: 'HEAD', Options: 'OPTIONS' };

// onRequest handlers need an explicit method contract; new generic handlers fail
// generation until someone reviews their dispatch and authentication.
const GENERIC_METHODS = {
  '/api/home/employee-events': ['GET'],
  '/api/data-box-plus/internal-daily-digest': ['POST'],
  '/api/data-box-plus/daily-digest-resend': ['GET', 'POST'],
  '/api/data-box-plus/digest-links/revoke': ['POST'],
  '/api/forpsi/oauth/access': ['GET', 'POST']
};

// These are transport/automation entrypoints, not user operations. Never mint
// internal service credentials or turn a connector actor into a webhook sender.
const EXCLUDED_EXACT = {
  '/api/me': 'Browser-cookie session status; connector identity is provided by smart_odpady_status and /api/ai/user/me.',
  '/api/forpsi/analysis': 'Server-to-server OpenAI analysis proxy; requires a separate service credential.',
  '/api/repair/runner': 'Automation runner; requires a separate service credential.',
  '/api/vehicle-tracking/driver-rating-evidence': 'Automation evidence collector; requires a separate service credential.',
  '/api/receivables/kb/oauth/callback': 'Browser OAuth callback, not an interactive API operation.',
  '/api/receivables/kb/oauth/registration-back': 'Browser bank-registration callback, not an interactive API operation.'
};
const REJECTED_METHODS = new Map([
  ...['analysis', 'brain', 'mail', 'personal-settings', 'send', 'setup'].map(name =>
    [`GET /api/forpsi/${name}`, 'The exported GET handler always returns HTTP 405.']),
  ['GET /api/receivables/kb/oauth/state', 'The exported GET handler always returns HTTP 405.']
]);

// Credentials/session creation and read endpoints that intentionally persist
// business state must never enter the read-only MCP tool merely because of GET.
const READ_WITH_EFFECTS = new Map([
  ['GET /api/ai/elevenlabs/signed-url', 'Creates an ElevenLabs conversation capability and records an AI action.']
]);

// Mixed command endpoints are conservatively classified by their strongest
// supported effect. The original handler still validates the selected command.
const SEND_PATTERNS = [
  /^\/api\/(?:ai\/)?absence(?:-requests)?(?:\/|$)/,
  /^\/api\/employee-medical-exams\/send-reminders$/,
  /^\/api\/employees\/\{id\}\/medical-exam-request$/,
  /^\/api\/customer-messages$/,
  /^\/api\/version-news\/notify$/,
  /^\/api\/forpsi\/(?:send|brain)$/,
  /^\/api\/driver-reports$/,
  /^\/api\/ai\/elevenlabs\/sarlota-voice-write-test$/,
  /^\/api\/rcs-sms-autopilot\/\{id\}\/review-send$/,
  /^\/api\/rcs\/messages$/,
  /^\/api\/data-box(?:-plus)?\/messages\/\{id\}\/(?:reply|email|instruction)$/,
  /^\/api\/data-box-plus\/drafts\/\{id\}\/send$/,
  /^\/api\/data-box-plus\/daily-digest-resend$/,
  /^\/api\/data-box\/actions\/\{id\}\/confirm$/,
  /^\/api\/data-box-plus\/recommendations\/\{id\}\/confirm$/,
  /^\/api\/ds\/rules\/run$/,
  /^\/api\/modules\/\{moduleKey\}\/rules\/run$/,
  /^\/api\/collection-routes\/test-notifications(?:\/\{jobId\}\/(?:process|retry-failures))?$/,
  /^\/api\/collection-routes\/(?:test-incidents\/\{incidentId\}\/(?:workflow|reply)|incidents\/\{incidentId\}\/actions)$/,
  /^\/api\/feedback-cases\/\{id\}\/(?:reply|codex)$/,
  /^\/api\/driver-reports\/\{id\}\/(?:handoff-patrik|schedule-service)$/,
  /^\/api\/receivables\/vistos\/payment-transfers\/(?:submit|\{id\}\/correction-submit)$/
];

const MODULE_NAMES = {
  'absence': 'Zaměstnanci a absence', 'ai': 'Šarlota a AI', 'ccs-fuel': 'Tankování CCS',
  'collection-routes': 'Trasy svozu', 'communication': 'Komunikace', 'customer-messages': 'Zákaznické zprávy',
  'data-box': 'Datové schránky', 'data-box-plus': 'Datové schránky Plus',
  'driver-reports': 'Hlášení řidičů', 'feedback': 'Připomínky', 'fleet': 'Vozový park',
  'forpsi': 'Firemní pošta', 'integrations': 'Integrace', 'jobs': 'Zakázky',
  'modules': 'Pravidla modulů', 'notifications': 'Oznámení', 'receivables': 'Pohledávky',
  'rcs-sms-autopilot': 'RCS a SMS', 'self-repair': 'Samoopravy', 'settings': 'Nastavení',
  'tyres': 'Pneumatiky', 'users': 'Uživatelé', 'vehicle-tracking': 'Sledování vozidel',
  'vistos': 'Vistos'
};

const VISTOS_QUERIES = {
  'integration-status': ['view', 'limit', 'cursor'],
  'jobs-list': ['q', 'period', 'from', 'to', 'status', 'driver', 'customer', 'vehicle', 'quality', 'pageSize', 'page', 'sort'],
  'job-detail': ['itemsPage'], 'job-history': ['before'], 'transfer-list': ['status', 'page']
};
// Reviewed delegated filters that the shallow source scanner cannot infer:
// ccsReport/ccsCsv pass URLSearchParams to ccsQuery in ccs-report.js, including
// loop-selected field names. These are discoverability hints, never a runtime
// allowlist; the original handler retains query validation and filtering.
const DELEGATED_QUERY_HINTS = {
  'GET /api/integrations/vistos/readiness': ['view', 'limit', 'cursor'],
  'GET /api/ccs': ['from', 'to', 'plate', 'product', 'driver', 'card', 'state', 'offset'],
  'GET /api/customers/companies': ['id', 'page', 'pageSize'],
  'GET /api/customers/contacts': ['companyId', 'id', 'page', 'pageSize'],
  'GET /api/vistos/entities/{entity}': ['page', 'pageSize', 'id', 'mode', 'columns'],
  'GET /api/communication/unmatched-replies': ['status', 'limit', 'offset'],
  'GET /api/notifications': ['dateFrom', 'dateTo', 'channel', 'status', 'type', 'employeeId', 'managerId', 'search', 'page', 'pageSize'],
  'GET /api/notifications/summary': ['dateFrom', 'dateTo']
};
// Review validation is delegated to small strict helpers. Keep these reviewed
// contracts explicit so discovery includes required concurrency fields as well
// as optional business fields, without widening the original authorization.
const REVIEW_BODY_HINTS = {
  'POST /api/users': ['id', 'name', 'email', 'phone', 'role', 'status', 'active', 'department', 'position', 'managerId', 'permissions', 'modules', 'allowedModules', 'deniedModules'],
  'PATCH /api/users/{id}': ['name', 'email', 'phone', 'role', 'status', 'active', 'department', 'position', 'managerId', 'permissions', 'modules', 'allowedModules', 'deniedModules'],
  'POST /api/vistos/import-preview': ['entity', 'columns', 'rows', 'exportedAt', 'scope'],
  'PATCH /api/communication/unmatched-replies/{id}': ['expectedUpdatedAt', 'assignedToUserId', 'status', 'note'],
  'PATCH /api/notifications/{id}/review': ['expectedRevision', 'reviewed', 'note']
};
const REVIEW_PERMISSION_HINTS = {
  'GET /api/vistos/dashboard': [{ module: 'vistos', action: 'view' }],
  'GET /api/vistos/entities': [{ module: 'vistos', action: 'view' }],
  'GET /api/vistos/entities/{entity}': [{ module: 'vistos', action: 'view' }],
  'POST /api/vistos/import-preview': [{ module: 'vistos', action: 'view' }, { module: 'integrations', action: 'manage' }],
  'GET /api/communication/unmatched-replies': [{ module: 'settings', action: 'view' }],
  'GET /api/communication/unmatched-replies/{id}': [{ module: 'settings', action: 'view' }],
  'PATCH /api/communication/unmatched-replies/{id}': [{ module: 'settings', action: 'view' }, { module: 'settings', action: 'manage' }],
  'GET /api/notifications/{id}/review': [{ module: 'reports', action: 'view' }],
  'PATCH /api/notifications/{id}/review': [{ module: 'reports', action: 'view' }, { module: 'reports', action: 'edit' }]
};
const REVIEW_CONTRACT_NOTES = {
  'GET /api/home/employee-events': 'Read-only home events for the current Europe/Prague day. Own/direct-report/HR visibility uses the live directory; anniversaries require private-personnel permission. Only approved vacations and verified active personnel appear. Optional signed cursor pages at most 200 employees, with incomplete/source-unavailable states and no notes, private dates or request history. No notification, persistence or schema write.',
  'POST /api/users': 'Admin-only account creation/upsert. Validates the fixed role and active supervisor, rejects self/cyclic supervision, derives managerName from the directory and prevents disabling or demoting the acting Admin through upsert. No notification is sent. Personnel-only cards never create login accounts implicitly.',
  'PATCH /api/users/{id}': 'Admin-only access administration, including ordinary account fields, roles, legacy grants and the direct supervisor. Clearing managerId is also an access change. Self-disable/demotion and supervisory cycles are rejected. Directory role and supervisor are authoritative for linked personnel cards.',
  'PATCH /api/users/{id}/disable': 'Admin-only account deactivation. The acting Admin cannot deactivate their own account. Existing browser and connector sessions re-read the live directory and lose access immediately on their next request.',
  'GET /api/employees': 'Own personnel data for driver, worker and readonly; direct-supervisor operational projection for leaders; authorized HR roles can see the full personnel scope. Team projections exclude contracts, address, internal notes and health details. Directory role/manager are authoritative; no-login personnel cards stay without login access.',
  'GET /api/employees/{id}': 'The same own/direct-supervisor/HR scope applies to direct IDs. access.canViewPrivateDetails, canViewDocuments, canViewMedicalExam and canEdit describe server authorization, not client-granted privileges.',
  'PATCH /api/employees/{id}': 'Requires absence:edit and authorized HR role. Only Admin changes access fields; linked role/manager updates go to the user directory. Stable card/user identities cannot be reassigned and personnel-only cards never acquire a login account.',
  'GET /api/absence-requests': 'Filters authorized employee IDs in SQL before applying the bounded limit. Uses the current directory supervisor rather than the stored request-time manager. Team results omit private notes. canApprove/canCancel are computed by the same predicates used by decision endpoints.',
  'GET /api/absence-requests/pending': 'Only requests this actor can currently approve are returned, with scope applied before the limit. Requires an approval grant and the current direct-supervisor relationship, or authorized Admin/Management scope. Own approvals are forbidden.',
  'POST /api/absence-requests': 'Unknown, inactive or personnel-only employee IDs are rejected; an explicit invalid target is never replaced with the actor. Other-employee creation requires authorized HR edit rights. Existing notification effects remain classified as send.',
  'GET /api/ai/elevenlabs/signed-url': 'Assistant access is independently authorized from the company dashboard. Personal roles may use only their own module context; company mailbox and test-route contexts remain denied. Creates a conversation capability and may contact the configured provider.',
  'GET /api/ai/search': 'Navigation and record sources honor effective module permissions and the same scoped application endpoints. Personal roles can search their own authorized data without company dashboard access.',
  'GET /api/vistos/dashboard': 'Read-only scoped Vistos overview distinguishing connected source availability, archive counts and existing module projections. Counts from overlapping sources are not added together and never prove a complete import. No background source scan or business mutation.',
  'GET /api/vistos/entities': 'Read-only entity registry linking the existing Vistos archive, live customer directory and fleet source, and verified finance projections. Connection, storage and import completeness are reported separately without duplicating records.',
  'GET /api/vistos/entities/{entity}': 'Bounded source-ID lookup and pagination for an allowlisted entity using archive, existing or live mode. Existing module, company and field disclosure permissions apply; source identifiers and verified source policies are preserved. Text filtering of the current page is not a global search.',
  'POST /api/vistos/import-preview': 'Admin-only read-only analysis of a decoded CSV/XLSX slice: at most 500 rows, 250 columns and 1 MiB JSON. Source schema is read from Vistos; client schema/verified flags are rejected. Returns counts, safe row/column diagnostics and audit hash, never source rows. Does not upload files, persist records, advance sync or authorize an import. Currency, references, scope, export completeness and API cutover still require review.',
  'GET /api/integrations/vistos/status': 'Read-only bounded synchronization summary, exact parent-checkpoint totals and latest 50 company-scoped runs with error codes. Capacity is measured against the approved plan; allowed capacity is not proof of completed synchronization. view=checkpoints returns metadata-only keyset pages; limit is 1–100 (default 50), cursor uses the previous nextCursor. Individual comparison payloads are not embedded in summaries or pages.',
  'GET /api/integrations/vistos/readiness': 'Admin-only bounded readiness summary. view=capacity measures approved capacity without loading checkpoints. view=checkpoints returns metadata-only keyset pages; limit is 1–100 (default 50), cursor uses the previous nextCursor. Truncation flags distinguish bounded summary lists from exact parent-checkpoint totals.',
  'GET /api/customers/companies': 'Read-only live Vistos company and branch directory. page starts at 1; pageSize is 1–50 (default 25). Optional id is an exact source record ID. No global text search or background import. Source identity, counts and pagination are validated; blocked source reads are errors, never an empty directory.',
  'GET /api/customers/contacts': 'Read-only live Vistos contacts. page starts at 1; pageSize is 1–50 (default 25). Optional id is an exact contact source ID; companyId filters the source Parent_FK only after filter verification. Source reference captions do not prove that the linked company exists. No global text search, contact edits, communication or LeadHub synchronization.',
  'GET /api/communication/unmatched-replies': 'Read-only manual-review queue. status is manual_queue (default), reviewed or all; limit 1–100 (default 50), offset 0–100000. No provider raw payload is exposed.',
  'GET /api/communication/unmatched-replies/{id}': 'Read updatedAt before a change. lastReview exposes only the latest review note and its actor, never provider raw payload.',
  'PATCH /api/communication/unmatched-replies/{id}': 'Requires expectedUpdatedAt from a fresh read (missing: 428; stale: 409). Optional assignedToUserId must identify an active directory user, or null clears assignment. status accepts manual_queue or reviewed; changing to reviewed requires a nonempty note. note is at most 2000 characters. Stores an atomic audit event and returns item plus auditId. Does not send a message or rewrite the original message or matching reason.',
  'GET /api/notifications/{id}/review': 'Read-only personal review of an existing notification, scoped to the current user. Missing review returns revision 0 without creating a table or record. Central notifications role restrictions also apply.',
  'PATCH /api/notifications/{id}/review': 'Requires expectedRevision from a fresh read (0 for a new personal review; stale: 409) and at least reviewed (boolean) or note (string, at most 2000 characters). Saves only the authenticated user\'s review; other users\' reviews are isolated. Central notifications role restrictions also apply. Does not alter delivery status, recipients, attempts or message contents and does not send or retry a notification. Read back the review after an uncertain result.'
};
const VISTOS_BODIES = {
  'integration-sync': ['entity', 'mode'], 'preferences': ['columns'],
  'transfer-preview': ['ids'], 'transfer-submit': ['ids', 'fingerprint'],
  'transfer-correction-preview': ['operation', 'amount', 'invoiceSourceId', 'reason'],
  'transfer-correction-submit': ['operation', 'amount', 'invoiceSourceId', 'reason', 'fingerprint'],
  'allocation-confirm': ['allocationId', 'invoiceSourceId', 'companyId', 'currencyId', 'amount', 'bankAccount', 'revision'],
  'execution-confirm': []
};

const normalize = path => path.split(sep).join('/');
const unique = values => [...new Set(values)].sort();

export async function listApiFiles(root = ROOT) {
  const found = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith('.js')) found.push(normalize(relative(root, path)));
    }
  }
  await visit(resolve(root, 'functions/api'));
  return found.sort();
}

export function routePath(source) {
  return '/' + source.replace(/^functions\//, '').replace(/\.js$/, '')
    .replace(/\/index$/, '').replace(/\[\[([^\]]+)\]\]/g, '{$1*}').replace(/\[([^\]]+)\]/g, '{$1}');
}

export function exclusionReason(source, path) {
  if (source.split('/').some(part => part.startsWith('_'))) return 'Cloudflare helper file; not an HTTP endpoint.';
  if (/^\/api\/(?:smart-connector|smart-mcp)(?:\/|$)/.test(path)) return 'Connector transport must not recursively invoke itself.';
  if (/^\/api\/auth(?:\/|$)/.test(path)) return 'Interactive login/logout transport; the connector uses its own OAuth flow.';
  if (/^\/api\/(?:public|voice|twilio)(?:\/|$)/.test(path) || /^\/api\/communication\/(?:inbound-email|twilio)(?:\/|$)/.test(path))
    return 'Public/provider webhook transport; not an authenticated user operation.';
  if (path.split('/').some(part => part === 'internal' || part.startsWith('internal-') || part.endsWith('-internal')))
    return 'Internal cron/service endpoint; user-facing alternatives retain their own authorization.';
  return EXCLUDED_EXACT[path] || null;
}

export function exportedMethods(sourceText, path) {
  const names = new Set();
  for (const match of sourceText.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let)\s+(onRequest(?:Get|Post|Put|Patch|Delete|Head|Options)?)\b/g)) names.add(match[1]);
  for (const match of sourceText.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const item of match[1].split(',')) {
      const exported = item.trim().split(/\s+as\s+/).at(-1);
      if (/^onRequest(?:Get|Post|Put|Patch|Delete|Head|Options)?$/.test(exported)) names.add(exported);
    }
  }
  const result = [];
  for (const name of names) {
    if (name === 'onRequest') {
      if (!GENERIC_METHODS[path]) throw new Error(`Review HTTP methods for new generic handler ${path} before exposing it through the connector.`);
      result.push(...GENERIC_METHODS[path].map(method => ({ method, exportName: name })));
    } else result.push({ method: METHOD_NAMES[name.slice('onRequest'.length)], exportName: name });
  }
  return result.sort((a, b) => a.method.localeCompare(b.method));
}

function methodSection(text, exportName) {
  const starts = [...text.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let)\s+(onRequest\w*)\b/g)];
  const match = starts.find(item => item[1] === exportName);
  if (!match) return text;
  const next = starts.find(item => item.index > match.index);
  const section = text.slice(match.index, next?.index ?? text.length);
  // An exported alias delegates to a named function declared earlier.
  const alias = section.match(/^export\s+const\s+onRequest\w*\s*=\s*(\w+)\s*;/);
  if (alias) {
    const fn = new RegExp(`(?:async\\s+)?function\\s+${alias[1]}\\s*\\(`).exec(text);
    if (fn) return text.slice(fn.index, match.index) + section;
  }
  return section;
}

function queryHints(text) {
  const names = [];
  for (const match of text.matchAll(/\.searchParams\.(?:get|getAll|has)\(\s*['"]([^'"]+)['"]/g)) names.push(match[1]);
  const aliases = [...text.matchAll(/\b(\w+)\s*=\s*(?:new URL\([^;\n]+?\)|\w+)\.searchParams\b/g)].map(match => match[1]);
  for (const alias of aliases) {
    const pattern = new RegExp(`\\b${alias}\\.(?:get|getAll|has)\\(\\s*['"]([^'"]+)['"]`, 'g');
    for (const match of text.matchAll(pattern)) names.push(match[1]);
  }
  return unique(names);
}

function bodyHints(text) {
  const fields = [];
  for (const match of text.matchAll(/\b(?:payload|body|input|command|rawPayload)\s*(?:\?\.|\.)(\w+)/g)) {
    if (match[1] && !['length', 'getReader'].includes(match[1])) fields.push(match[1]);
  }
  // Presence checks and direct destructuring are additional verifiable hints.
  for (const match of text.matchAll(/Object\.(?:hasOwn|prototype\.hasOwnProperty\.call)\(\s*(?:payload|body|input|command)\s*,\s*['"]([^'"]+)['"]/g)) fields.push(match[1]);
  return unique(fields.filter(field => /^[A-Za-z_$][\w$]*$/.test(field)));
}

function formHints(text) {
  return unique([...text.matchAll(/\b(?:form|formData)\.(?:get|getAll|has)\(\s*['"]([^'"]+)['"]/g)].map(match => match[1]));
}

function permissionHints(text) {
  const hints = [];
  for (const match of text.matchAll(/(?:requireUserPermission\(\s*env\s*,\s*request|hasPermission\(\s*(?:user|actor|auth\.user))\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/g))
    hints.push({ module: match[1], action: match[2] });
  if (/requireAdmin\(\s*env\s*,\s*request\s*\)/.test(text)) hints.push({ module: '*', action: '*' });
  return [...new Map(hints.map(hint => [`${hint.module}:${hint.action}`, hint])).values()];
}

function commandHints(text) {
  const result = {};
  const add = (field, values) => { result[field] = unique([...(result[field] || []), ...values]); };
  for (const match of text.matchAll(/\b(?:(?:payload|body|input|command)\??\.)?(action|operation|mode)\s*===?\s*['"]([^'"]+)['"]/g)) add(match[1], [match[2]]);
  for (const match of text.matchAll(/\[([^\]]+)\]\.includes\(\s*(?:(?:payload|body|input|command)\??\.)?(action|operation|mode)\s*\)/g)) {
    const values = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map(item => item[1]);
    if (values.length) add(match[2], values);
  }
  // Forpsi Brain validates command.operation against this exact Set.
  const set = text.match(/const\s+allowed\s*=\s*new Set\(\[([^\]]+)\]\)/);
  if (set && /allowed\.has\(command\.operation\)/.test(text)) add('operation', [...set[1].matchAll(/['"]([^'"]+)['"]/g)].map(item => item[1]));
  return result;
}

function functionSection(text, name) {
  const declarations = [...text.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/gm)];
  const declaration = declarations.find(item => item[1] === name);
  if (!declaration) return '';
  return text.slice(declaration.index, declarations.find(item => item.index > declaration.index)?.index ?? text.length);
}

async function importedHelperHints(root, source, text, section, cache) {
  const chunks = [], sources = [];
  for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (!match[2].startsWith('.')) continue;
    const helperPath = resolve(root, dirname(source), match[2]);
    if (!helperPath.startsWith(resolve(root, 'functions/_lib') + sep)) continue;
    if (helperPath.endsWith(`${sep}auth.js`)) continue;
    const called = match[1].split(',').map(value => value.trim().split(/\s+as\s+/))
      .filter(parts => new RegExp(`\\b${parts.at(-1)}\\s*\\(`).test(section));
    if (!called.length) continue;
    if (!cache.has(helperPath)) cache.set(helperPath, await readFile(helperPath, 'utf8'));
    const helperText = cache.get(helperPath);
    for (const [name] of called) {
      const body = functionSection(helperText, name);
      if (body) { chunks.push(body); sources.push(normalize(relative(root, helperPath))); }
    }
  }
  return { text: chunks.join('\n'), sources: unique(sources) };
}

function operationModule(path, permissions) {
  if (path === '/api/home/employee-events') return 'absence';
  const first = path.split('/')[2];
  const aliases = { employees: 'absence', 'employee-medical-exams': 'absence', 'absence-requests': 'absence', 'absence-settings': 'absence', vehicles: 'fleet', customers: 'vistos', ccs: 'ccs-fuel', ds: 'data-box', 'feedback-cases': 'feedback', 'feedback-case-notifications': 'feedback', 'module-feedback': 'feedback', repair: 'self-repair', 'theme-settings': 'settings', 'system-check': 'settings', 'version-news': 'settings', me: 'users', rcs: 'rcs-sms-autopilot', 'sarlota-promo': 'ai' };
  if (first === 'ai' || first === 'forpsi' || first === 'modules') return first;
  return aliases[first] || first || permissions.find(item => item.module !== '*')?.module || 'settings';
}

function classify(method, path, text, commands = {}) {
  const id = `${method} ${path}`;
  if (READ_WITH_EFFECTS.has(id)) return { action: 'write', effectNote: READ_WITH_EFFECTS.get(id) };
  if (method === 'GET' || method === 'HEAD') return { action: 'read' };
  if (method === 'DELETE' || /\/sarlota-smart-2-delete$/.test(path)) return { action: 'delete' };
  if (SEND_PATTERNS.some(pattern => pattern.test(path)) || /\b(?:send(?:Absence|MedicalExam|Customer|DataBox|Feedback|Version)|dispatch[A-Z]\w*Notification)\w*\(/.test(text))
    return { action: 'send', effectNote: 'This endpoint can send a message, notification or external submission; command-specific checks remain in the application.' };
  if (Object.values(commands).flat().some(command => /^(?:delete|remove|discard|revoke|reset|clear|replace_draft)(?:_|$)/.test(command)) || path.endsWith('/digest-links/revoke'))
    return { action: 'delete', effectNote: 'This mixed endpoint includes deletion, revocation, discard or replacement; treat the entire operation conservatively.' };
  return { action: 'write' };
}

export async function buildCatalog(root = ROOT) {
  const files = await listApiFiles(root), operations = [], exclusions = [];
  const sourceCache = new Map();
  for (const source of files) {
    const text = await readFile(resolve(root, source), 'utf8'), path = routePath(source);
    const reason = exclusionReason(source, path);
    if (reason) { exclusions.push({ source, path, reason }); continue; }
    const methods = exportedMethods(text, path);
    if (!methods.length) throw new Error(`Unclassified API file has no reviewed handler: ${source}`);
    let metadataText = text, metadataSource = source;
    const reexport = text.match(/export\s*\{[^}]*onRequest[^}]*\}\s*from\s*['"]([^'"]+)['"]/);
    if (reexport) {
      metadataSource = normalize(relative(root, resolve(root, dirname(source), reexport[1])));
      metadataText = await readFile(resolve(root, metadataSource), 'utf8');
    }
    for (const { method, exportName } of methods) {
      const id = `${method} ${path}`;
      if (REJECTED_METHODS.has(id) || method === 'OPTIONS') {
        exclusions.push({ source, path, method, reason: REJECTED_METHODS.get(id) || 'CORS transport handler, not a user operation.' });
        continue;
      }
      const section = methodSection(metadataText, exportName);
      const helpers = await importedHelperHints(root, metadataSource, metadataText, section, sourceCache);
      const permissions = REVIEW_PERMISSION_HINTS[id] ? [...REVIEW_PERMISSION_HINTS[id]] : permissionHints(section);
      if (!permissions.length) permissions.push(...permissionHints(metadataText), ...permissionHints(helpers.text));
      const queryParams = unique([...queryHints(metadataText), ...queryHints(helpers.text), ...(DELEGATED_QUERY_HINTS[id] || [])]);
      const bodyFields = ['GET', 'HEAD'].includes(method) ? [] : unique([...bodyHints(metadataText), ...bodyHints(helpers.text), ...(REVIEW_BODY_HINTS[id] || [])]);
      const formFields = ['GET', 'HEAD'].includes(method) ? [] : formHints(metadataText);
      const notes = ['Field names are source-derived hints, not a complete schema. Required fields, types and all authorization remain enforced by the original handler.'];
      if (helpers.sources.length) notes.push('Helper field names may describe conditional branches; do not treat them as required fields.');
      if (REVIEW_CONTRACT_NOTES[id]) notes.push(REVIEW_CONTRACT_NOTES[id]);
      const vistos = metadataText.match(/handleVistosRequest\(context,\s*['"]([^'"]+)['"]\)/)?.[1];
      if (vistos) {
        queryParams.push('company', 'installation', ...(VISTOS_QUERIES[vistos] || []));
        if (method !== 'GET') bodyFields.push(...(VISTOS_BODIES[vistos] || []));
        const module = vistos.startsWith('transfer') || vistos === 'allocation-confirm' ? 'receivables' : vistos.startsWith('integration') ? 'integrations' : 'jobs';
        const action = vistos === 'allocation-confirm' || module === 'integrations' || vistos === 'execution-confirm' ? 'manage' : ['transfer-preview', 'transfer-submit'].includes(vistos) || vistos.startsWith('transfer-correction') ? 'vistos_write' : 'view';
        permissions.push({ module, action });
        notes.push('Delegates to functions/_lib/vistos-jobs-api.js; company scope and effective finance, personal-data and Vistos-write permissions are checked there.');
      }
      if (/require(?:\w+)\(/.test(section) && !permissions.length) notes.push('Authorization is delegated to the application helper; absence of permission hints is not an unrestricted grant.');
      const commands = ['GET', 'HEAD'].includes(method) ? {} : commandHints(metadataText + '\n' + helpers.text);
      const module = operationModule(path, permissions), effect = classify(method, path, section, commands);
      const bodyEncoding = ['GET', 'HEAD'].includes(method) ? 'none' : /\.formData\(|boundedForm\(/.test(metadataText) ? (/readJson\(|request\.json\(|JSON\.parse\(/.test(metadataText) ? 'json-or-multipart' : 'multipart') : 'json';
      const verbs = { read: 'Čtení', write: 'Zápis', delete: 'Smazání', send: 'Odeslání nebo změna s oznámením' };
      operations.push({
        id, method, path, module, summary: `${verbs[effect.action]} · ${MODULE_NAMES[module] || module} · ${path}`,
        source, pathParams: [...path.matchAll(/\{([^}]+)\}/g)].map(match => match[1]),
        queryParams: unique(queryParams), bodyFields: unique(bodyFields), bodyEncoding,
        ...(formFields.length ? { formFields } : {}), permissions, permissionsMode: 'handler-enforced',
        ...(helpers.sources.length ? { helperSources: helpers.sources } : {}),
        ...(Object.keys(commands).length ? { commandValues: commands } : {}),
        metadataNote: notes.join(' '), ...effect, exportName
      });
    }
  }
  operations.sort((a, b) => a.id.localeCompare(b.id));
  const ids = operations.map(item => item.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate method/path in the Smart connector catalog.');
  return { operations, exclusions: exclusions.sort((a, b) => `${a.source} ${a.method || ''}`.localeCompare(`${b.source} ${b.method || ''}`)), sourceFileCount: files.length };
}

export function renderCatalog({ operations, exclusions, sourceFileCount }) {
  const sources = unique(operations.map(item => item.source));
  const imports = sources.map((source, index) => `import * as route${index} from ${JSON.stringify('../' + source.slice('functions/'.length))};`);
  const rows = operations.map(({ exportName, ...item }) => `  Object.freeze({ ...${JSON.stringify(item)}, handler: route${sources.indexOf(item.source)}.${exportName} })`);
  return [
    '// Generated by scripts/generate-smart-connector-catalog.mjs. Do not edit by hand.',
    '// Static imports preserve Cloudflare bundling and the application\'s actual authorization/validation.',
    ...imports, '', `export const SMART_API_SOURCE_FILE_COUNT = ${sourceFileCount};`,
    `export const SMART_EXCLUDED_ROUTES = Object.freeze(${JSON.stringify(exclusions, null, 2)});`,
    '', 'export const SMART_OPERATIONS = Object.freeze([', rows.join(',\n'), ']);', ''
  ].join('\n');
}

export async function generateCatalog({ root = ROOT, check = false } = {}) {
  const catalog = await buildCatalog(root), rendered = renderCatalog(catalog), output = resolve(root, OUTPUT);
  if (check) {
    let existing;
    try { existing = await readFile(output, 'utf8'); } catch { existing = ''; }
    if (existing !== rendered) throw new Error('Smart connector catalog is stale. Run node scripts/generate-smart-connector-catalog.mjs and review the changed operations.');
  } else await writeFile(output, rendered);
  return catalog;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--check')) throw new Error('Usage: node scripts/generate-smart-connector-catalog.mjs [--check]');
  const catalog = await generateCatalog({ check: args.includes('--check') });
  console.log(`Smart connector catalog ${args.includes('--check') ? 'verified' : 'generated'}: ${catalog.operations.length} operations from ${catalog.sourceFileCount} API files; ${catalog.exclusions.length} documented exclusions.`);
}
