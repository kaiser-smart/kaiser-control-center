import { hasPermission, isSupervisorRole, isUserActive, normalizeRole } from "../../src/permissions.js";
import { getAuditDatabase, getCoreDatabase } from "./databases.js";
import {
  beginCrossDatabaseWorkflow,
  recordWorkflowAttempt,
  updateCrossDatabaseWorkflow
} from "./cross-database-workflows.js";

const REQUEST_TYPES = new Set(["vacation", "sick", "doctor", "care", "compensatory_leave", "unpaid_leave", "other"]);
const APPROVAL_TYPES = new Set(["vacation", "doctor", "care", "compensatory_leave", "unpaid_leave", "other"]);
const REQUEST_STATUSES = new Set(["draft", "pending_approval", "approved", "rejected", "cancelled", "recorded"]);

const TYPE_LABELS = {
  vacation: "Dovolená",
  sick: "Nemoc",
  doctor: "Lékař",
  care: "OČR",
  compensatory_leave: "Náhradní volno",
  unpaid_leave: "Neplacené volno",
  other: "Jiná nepřítomnost"
};

const TYPE_ALIASES = {
  "dovolená": "vacation",
  dovolena: "vacation",
  nemoc: "sick",
  "lékař": "doctor",
  lekar: "doctor",
  "očr": "care",
  ocr: "care",
  "náhradní volno": "compensatory_leave",
  "nahradni volno": "compensatory_leave",
  "neplacené volno": "unpaid_leave",
  "neplacene volno": "unpaid_leave",
  "jiná nepřítomnost": "other",
  "jina nepritomnost": "other",
  "jiná absence": "other",
  "jina absence": "other"
};

const STATUS_LABELS = {
  draft: "Rozpracováno",
  pending_approval: "Čeká na schválení",
  approved: "Schváleno",
  rejected: "Zamítnuto",
  cancelled: "Zrušeno",
  recorded: "Evidováno"
};

const STATUS_ALIASES = {
  pending: "pending_approval",
  "nová žádost": "draft",
  "nova zadost": "draft",
  "čeká na schválení": "pending_approval",
  "ceka na schvaleni": "pending_approval",
  schváleno: "approved",
  schvaleno: "approved",
  zamítnuto: "rejected",
  zamitnuto: "rejected",
  zrušeno: "cancelled",
  zruseno: "cancelled",
  evidováno: "recorded",
  evidovano: "recorded"
};

export class AbsenceRequestStoreError extends Error {
  constructor(message, status = 400, code = "absence_request_store_error") {
    super(message);
    this.name = "AbsenceRequestStoreError";
    this.status = status;
    this.code = code;
  }
}

function absenceDatabase(env, required = false) {
  return getCoreDatabase(env, { required });
}

function absenceAuditDatabase(env, required = false) {
  return getAuditDatabase(env, { required });
}

function cleanString(value) {
  return String(value ?? "").trim();
}

function nullableString(value) {
  const cleaned = cleanString(value);
  return cleaned || null;
}

function normalizeLookup(value) {
  return cleanString(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function sameId(left, right) {
  return Boolean(cleanString(left) && cleanString(right)) &&
    cleanString(left).toLowerCase() === cleanString(right).toLowerCase();
}

function dateValue(value) {
  const cleaned = cleanString(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(cleaned) ? cleaned : "";
}

function timeValue(value) {
  const cleaned = cleanString(value);
  if (!/^\d{2}:\d{2}$/.test(cleaned)) {
    return "";
  }

  const [hours, minutes] = cleaned.split(":").map(Number);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return "";
  }

  return cleaned;
}

function timeMinutes(value) {
  const time = timeValue(value);
  if (!time) {
    return null;
  }

  const [hours, minutes] = time.split(":").map(Number);
  return (hours * 60) + minutes;
}

function isoNow() {
  return new Date().toISOString();
}

function addDays(isoDate, amount) {
  const date = new Date(`${isoDate}T12:00:00`);
  date.setDate(date.getDate() + amount);
  return date.toISOString().slice(0, 10);
}

function countDays(dateFrom, dateTo, halfDay = false) {
  const from = new Date(`${dateFrom}T12:00:00`);
  const to = new Date(`${dateTo}T12:00:00`);

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) {
    return 0;
  }

  if (halfDay) {
    return 0.5;
  }

  return Math.floor((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000)) + 1;
}

function countHours(startTime, endTime) {
  const start = timeMinutes(startTime);
  const end = timeMinutes(endTime);

  if (start === null || end === null || end <= start) {
    return 0;
  }

  return (end - start) / 60;
}

function isHalfHourStep(value) {
  const minutes = timeMinutes(value);
  return minutes !== null && minutes % 30 === 0;
}

function randomId(prefix) {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  return `${prefix}-${suffix}`;
}

async function absenceRequestColumns(db) {
  try {
    const result = await db.prepare("PRAGMA table_info(absence_requests)").all();
    return new Set((result.results || []).map((row) => cleanString(row.name)));
  } catch (error) {
    console.error("absence_requests.schema_read_failed", { message: error.message });
    return new Set();
  }
}

function hasDoctorHoursColumns(columns) {
  return ["unit", "start_time", "end_time", "hours"].every((columnName) => columns.has(columnName));
}

function normalizeType(value) {
  const direct = cleanString(value);
  const type = TYPE_ALIASES[normalizeLookup(direct)] || direct;

  if (!REQUEST_TYPES.has(type)) {
    throw new AbsenceRequestStoreError("Vyberte typ nepřítomnosti.", 400, "absence_type_invalid");
  }

  return type;
}

function normalizeStatus(value) {
  const direct = cleanString(value);
  const status = STATUS_ALIASES[normalizeLookup(direct)] || direct;

  return REQUEST_STATUSES.has(status) ? status : "";
}

function initialStatusForType(type) {
  return APPROVAL_TYPES.has(type) ? "pending_approval" : "recorded";
}

function canViewAllAbsenceRequests(currentUser) {
  const role = normalizeRole(currentUser?.role);
  return hasPermission(currentUser, "absence", "view") && ["admin", "management", "kancelar"].includes(role);
}

function canCreateForOtherEmployee(currentUser) {
  return canViewAllAbsenceRequests(currentUser) && hasPermission(currentUser, "absence", "edit");
}

function currentEmployee(users, item) {
  return users.find((user) => sameId(user.id, item?.employeeId));
}

function isDirectManager(currentUser, item, users) {
  return isSupervisorRole(currentUser) &&
    sameId(currentUser?.id, currentEmployee(users, item)?.managerId);
}

function visibleToUser(currentUser, item, users) {
  if (!hasPermission(currentUser, "absence", "view")) {
    return false;
  }
  if (canViewAllAbsenceRequests(currentUser)) {
    return true;
  }

  if (sameId(currentUser?.id, item.employeeId)) {
    return true;
  }

  return isDirectManager(currentUser, item, users);
}

function canApproveRequest(currentUser, request, users) {
  if (!request || !hasPermission(currentUser, "absence", "view") ||
      !hasPermission(currentUser, "absence", "approve") ||
      sameId(currentUser?.id, request.employeeId)) {
    return false;
  }

  const status = normalizeStatus(request.status);
  if (status !== "pending_approval") {
    return false;
  }

  if (["admin", "management"].includes(normalizeRole(currentUser?.role))) {
    return true;
  }

  return isDirectManager(currentUser, request, users);
}

function canCancelRequest(currentUser, request) {
  return hasPermission(currentUser, "absence", "create") &&
    ["pending_approval", "draft"].includes(normalizeStatus(request?.status)) && (
      sameId(currentUser?.id, request?.employeeId) || canCreateForOtherEmployee(currentUser)
    );
}

function requestForViewer(currentUser, request, users) {
  const employee = currentEmployee(users, request);
  const manager = users.find((user) => sameId(user.id, employee?.managerId));
  const privateDetails = canViewAllAbsenceRequests(currentUser) || sameId(currentUser?.id, request.employeeId);
  const result = {
    ...request,
    // A changed supervisor takes effect for existing requests immediately.
    managerId: cleanString(employee?.managerId),
    managerName: cleanString(manager?.name),
    managerEmail: cleanString(manager?.email),
    managerPhone: cleanString(manager?.phone),
    canApprove: canApproveRequest(currentUser, request, users),
    canCancel: canCancelRequest(currentUser, request),
    accessScope: sameId(currentUser?.id, request.employeeId) ? "self" : (privateDetails ? "company" : "team"),
    canViewPrivateDetails: privateDetails
  };
  if (!privateDetails) {
    for (const key of ["note", "rejectionReason", "employeeEmail", "employeePhone", "managerEmail", "managerPhone"]) {
      delete result[key];
    }
    result.history = [];
  }
  return result;
}

export function absenceRequestForNotification(request, users) {
  const employee = currentEmployee(users, request);
  const manager = users.find((user) => sameId(user.id, employee?.managerId));
  const authorizedManager = manager && isSupervisorRole(manager) &&
    hasPermission(manager, "absence", "view") && hasPermission(manager, "absence", "approve") ? manager : null;
  return {
    ...request,
    employeeEmail: isUserActive(employee) ? cleanString(employee?.email) : "",
    employeePhone: isUserActive(employee) ? cleanString(employee?.phone) : "",
    managerId: cleanString(authorizedManager?.id),
    managerName: cleanString(authorizedManager?.name),
    managerEmail: cleanString(authorizedManager?.email),
    managerPhone: cleanString(authorizedManager?.phone)
  };
}

function boundedLimit(value, fallback = 100) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.min(Math.floor(parsed), 200)) : fallback;
}

function directoryScope(currentUser, users, { mine = false, approval = false, managerId = "" } = {}) {
  if (!hasPermission(currentUser, "absence", "view") || (approval && !hasPermission(currentUser, "absence", "approve"))) {
    return { clause: "0 = 1", bindings: [] };
  }
  const global = approval
    ? ["admin", "management"].includes(normalizeRole(currentUser?.role))
    : canViewAllAbsenceRequests(currentUser);
  const clauses = [];
  const bindings = [];
  if (mine || !global) {
    const ids = users.filter((employee) => (
      mine ? sameId(currentUser?.id, employee.id) : (
        (!approval && sameId(currentUser?.id, employee.id)) ||
        (isSupervisorRole(currentUser) && sameId(employee.managerId, currentUser?.id))
      )
    )).map((employee) => cleanString(employee.id).toLowerCase());
    // One bound JSON value avoids D1's parameter ceiling for larger teams.
    clauses.push("lower(employee_id) IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(ids));
  }
  if (approval) {
    clauses.push("lower(employee_id) <> lower(?)");
    bindings.push(cleanString(currentUser?.id));
  }
  if (managerId) {
    const ids = users.filter((employee) => sameId(employee.managerId, managerId))
      .map((employee) => cleanString(employee.id).toLowerCase());
    clauses.push("lower(employee_id) IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(ids));
  }
  return { clause: clauses.join(" AND ") || "1 = 1", bindings };
}

function historyFromRow(row) {
  return {
    id: cleanString(row.id),
    absenceRequestId: cleanString(row.absence_request_id),
    fromStatus: normalizeStatus(row.from_status) || cleanString(row.from_status),
    fromStatusLabel: STATUS_LABELS[normalizeStatus(row.from_status)] || cleanString(row.from_status),
    toStatus: normalizeStatus(row.to_status) || cleanString(row.to_status),
    toStatusLabel: STATUS_LABELS[normalizeStatus(row.to_status)] || cleanString(row.to_status),
    changedByUserId: cleanString(row.changed_by_user_id),
    changedByName: cleanString(row.changed_by_name),
    changedAt: cleanString(row.changed_at),
    note: cleanString(row.note)
  };
}

function requestFromRow(row, history = []) {
  if (!row) {
    return null;
  }

  const type = cleanString(row.type);
  const typeCode = TYPE_ALIASES[normalizeLookup(type)] || type;
  const status = normalizeStatus(row.status) || cleanString(row.status);
  const managerId = cleanString(row.manager_id);
  const managerName = cleanString(row.manager_name);
  const approverId = cleanString(row.approver_id || row.approver_user_id);

  return {
    id: cleanString(row.id),
    employeeId: cleanString(row.employee_id),
    employeeName: cleanString(row.employee_name),
    employeeEmail: cleanString(row.employee_email),
    employeePhone: cleanString(row.employee_phone),
    type: typeCode,
    typeLabel: TYPE_LABELS[typeCode] || typeCode,
    dateFrom: dateValue(row.date_from),
    dateTo: dateValue(row.date_to),
    halfDay: Boolean(row.half_day),
    halfDayFrom: Boolean(row.half_day),
    halfDayTo: false,
    unit: cleanString(row.unit) || "days",
    startTime: timeValue(row.start_time),
    endTime: timeValue(row.end_time),
    hours: Number(row.hours || 0),
    note: cleanString(row.note),
    status,
    statusLabel: STATUS_LABELS[status] || status,
    daysCount: Number(row.days_count || 0),
    managerId,
    managerName,
    managerEmail: cleanString(row.manager_email),
    managerPhone: cleanString(row.manager_phone),
    approverId,
    approverName: cleanString(row.approver_name),
    approverUserId: approverId || managerId,
    submittedAt: cleanString(row.submitted_at || row.created_at),
    approvedAt: cleanString(row.approved_at),
    rejectedAt: cleanString(row.rejected_at),
    rejectionReason: cleanString(row.rejection_reason),
    reminderSentAt: cleanString(row.reminder_sent_at),
    department: cleanString(row.department),
    team: cleanString(row.team),
    createdByUserId: cleanString(row.created_by_user_id),
    createdAt: cleanString(row.created_at),
    updatedAt: cleanString(row.updated_at),
    history
  };
}

function normalizeInput(input, users, currentUser) {
  if (!hasPermission(currentUser, "absence", "create")) {
    throw new AbsenceRequestStoreError("Nemáte oprávnění vytvořit žádost.", 403, "absence_create_forbidden");
  }
  const type = normalizeType(input?.type);
  const dateFrom = dateValue(input?.dateFrom);
  const rawDateTo = dateValue(input?.dateTo);
  const isDoctorHours = type === "doctor";
  const halfDay = isDoctorHours ? false : Boolean(input?.halfDay || input?.halfDayFrom || input?.halfDayTo);
  const employeeId = cleanString(input?.employeeId || currentUser?.id);

  if (!dateFrom) {
    throw new AbsenceRequestStoreError("Vyberte datum začátku.", 400, "absence_date_from_required");
  }

  const startTime = isDoctorHours ? timeValue(input?.startTime) : "";
  const endTime = isDoctorHours ? timeValue(input?.endTime) : "";
  const dateTo = isDoctorHours ? dateFrom : (rawDateTo || dateFrom);
  let daysCount = 0;
  let hours = 0;

  if (isDoctorHours) {
    if (!startTime || !endTime) {
      throw new AbsenceRequestStoreError("U lékaře zadejte čas od a čas do.", 400, "absence_doctor_time_required");
    }

    if (!isHalfHourStep(startTime) || !isHalfHourStep(endTime)) {
      throw new AbsenceRequestStoreError("Čas lékaře zadávejte po 30 minutách.", 400, "absence_doctor_time_step_invalid");
    }

    hours = countHours(startTime, endTime);
    if (hours <= 0) {
      throw new AbsenceRequestStoreError("Čas do musí být po času od.", 400, "absence_doctor_time_range_invalid");
    }
  } else {
    daysCount = countDays(dateFrom, dateTo, halfDay);
    if (daysCount <= 0) {
      throw new AbsenceRequestStoreError("Zkontrolujte datum.", 400, "absence_date_range_invalid");
    }
  }

  if (!sameId(employeeId, currentUser?.id) && !canCreateForOtherEmployee(currentUser)) {
    throw new AbsenceRequestStoreError("Můžete vytvořit jen vlastní žádost.", 403, "absence_create_forbidden");
  }

  const employee = users.find((user) => sameId(user.id, employeeId));
  if (!employee) {
    throw new AbsenceRequestStoreError("Vybraný zaměstnanec nemá propojený uživatelský účet.", 404, "absence_employee_not_found");
  }
  if (!isUserActive(employee)) {
    throw new AbsenceRequestStoreError("Vybraný uživatelský účet není aktivní.", 400, "absence_employee_inactive");
  }
  const manager = users.find((user) => sameId(user.id, employee?.managerId));
  const now = isoNow();
  const status = initialStatusForType(type);

  return {
    id: randomId("absence-request"),
    employeeId: cleanString(employee?.id || employeeId),
    employeeName: cleanString(employee?.name || currentUser?.name || "Uživatel"),
    employeeEmail: cleanString(employee?.email),
    employeePhone: cleanString(employee?.phone),
    type,
    dateFrom,
    dateTo,
    halfDay,
    unit: isDoctorHours ? "hours" : "days",
    startTime,
    endTime,
    hours,
    note: cleanString(input?.note),
    status,
    daysCount,
    managerId: cleanString(employee?.managerId),
    managerName: cleanString(employee?.managerName || manager?.name),
    managerEmail: cleanString(manager?.email),
    managerPhone: cleanString(manager?.phone),
    approverId: "",
    approverName: "",
    submittedAt: now,
    approvedAt: "",
    rejectedAt: "",
    rejectionReason: "",
    reminderSentAt: "",
    department: cleanString(employee?.department || currentUser?.department),
    team: cleanString(employee?.team || employee?.department || currentUser?.department),
    createdByUserId: cleanString(currentUser?.id),
    createdAt: now,
    updatedAt: now
  };
}

async function executeAbsenceHistoryWorkflow(env, workflow, payload = {}) {
  const auditDb = absenceAuditDatabase(env, true);
  const startedAt = isoNow();
  const idempotencyKey = cleanString(workflow?.idempotency_key);

  try {
    await auditDb
      .prepare(`
        INSERT INTO absence_approval_history (
          id,
          absence_request_id,
          from_status,
          to_status,
          changed_by_user_id,
          changed_by_name,
          changed_at,
          note,
          idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> '' DO NOTHING
      `)
      .bind(
        `absence-history-${workflow.id}`,
        cleanString(payload.requestId),
        nullableString(payload.fromStatus),
        cleanString(payload.toStatus),
        nullableString(payload.changedByUserId),
        nullableString(payload.changedByName),
        cleanString(payload.changedAt),
        nullableString(payload.note),
        idempotencyKey
      )
      .run();

    await recordWorkflowAttempt(env, {
      workflowId: workflow.id,
      databaseDomain: "audit",
      operationName: "absence_history_insert",
      status: "completed",
      startedAt,
      finishedAt: isoNow(),
      metadata: { idempotencyKey }
    });
    await updateCrossDatabaseWorkflow(env, workflow.id, { status: "completed" });
    return { workflowId: workflow.id, idempotencyKey };
  } catch (error) {
    const nextAttemptAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    try {
      await recordWorkflowAttempt(env, {
        workflowId: workflow.id,
        databaseDomain: "audit",
        operationName: "absence_history_insert",
        status: "failed",
        errorMessage: error?.message,
        startedAt,
        finishedAt: isoNow(),
        metadata: { idempotencyKey }
      });
    } catch {
      // Výpadek AUDIT nesmí zneplatnit již uložený provozní záznam v CORE.
    }
    await updateCrossDatabaseWorkflow(env, workflow.id, {
      status: "failed",
      lastError: error?.message,
      nextAttemptAt
    });
    throw error;
  }
}

async function appendHistory(env, requestId, fromStatus, toStatus, currentUser, note = "", changedAt = isoNow()) {
  const idempotencyKey = [
    "absence-history",
    cleanString(requestId),
    cleanString(toStatus),
    cleanString(changedAt)
  ].join(":");
  const payload = {
    requestId: cleanString(requestId),
    fromStatus: cleanString(fromStatus),
    toStatus: cleanString(toStatus),
    changedByUserId: cleanString(currentUser?.id),
    changedByName: cleanString(currentUser?.name || currentUser?.email),
    changedAt: cleanString(changedAt),
    note: cleanString(note)
  };
  const workflow = await beginCrossDatabaseWorkflow(env, {
    workflowType: "absence_history_append",
    idempotencyKey,
    payload,
    compensation: {
      strategy: "retry_audit_append",
      coreRollbackRequired: false
    }
  });
  return executeAbsenceHistoryWorkflow(env, workflow, payload);
}

export async function retryFailedAbsenceHistoryWorkflows(env, options = {}) {
  const coreDb = absenceDatabase(env, true);
  const limit = Math.max(1, Math.min(Number(options.limit || 25), 100));
  const now = cleanString(options.now) || isoNow();
  const result = await coreDb.prepare(`
    SELECT *
    FROM cross_database_workflows
    WHERE workflow_type = 'absence_history_append'
      AND status = 'failed'
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    ORDER BY updated_at ASC
    LIMIT ?
  `).bind(now, limit).all();
  const workflows = result.results || [];
  let completed = 0;
  let failed = 0;

  for (const workflow of workflows) {
    try {
      const payload = JSON.parse(workflow.payload_json || "{}");
      await executeAbsenceHistoryWorkflow(env, workflow, payload);
      completed += 1;
    } catch {
      failed += 1;
    }
  }

  return {
    status: failed ? "partial" : "completed",
    selected: workflows.length,
    completed,
    failed
  };
}

async function appendHistorySafely(env, requestId, fromStatus, toStatus, currentUser, note = "", changedAt = isoNow()) {
  try {
    const workflow = await appendHistory(
      env,
      requestId,
      fromStatus,
      toStatus,
      currentUser,
      note,
      changedAt
    );
    return { ok: true, ...workflow };
  } catch (error) {
    console.error("absence_requests.history_append_failed", { message: error.message });
    return { ok: false, code: "absence_history_append_failed" };
  }
}

async function historyForRequest(env, requestId) {
  const db = absenceAuditDatabase(env);
  if (!db) return [];
  try {
    const result = await db
      .prepare("SELECT * FROM absence_approval_history WHERE absence_request_id = ? ORDER BY changed_at DESC")
      .bind(requestId)
      .all();

    return (result.results || []).map(historyFromRow);
  } catch (error) {
    console.error("absence_requests.history_read_failed", { message: error.message });
    return [];
  }
}

async function requestById(env, db, requestId, includeHistory = false) {
  const row = await db
    .prepare("SELECT * FROM absence_requests WHERE id = ? LIMIT 1")
    .bind(requestId)
    .first();

  if (!row) {
    return null;
  }

  const history = includeHistory ? await historyForRequest(env, requestId) : [];
  return requestFromRow(row, history);
}

export function absenceRequestApiStatus(env) {
  return absenceDatabase(env) ? "ready" : "waiting";
}

export async function listAbsenceRequests(env, users, currentUser, options = {}) {
  const db = absenceDatabase(env, true);
  const mineOnly = options.mine === true;
  const limit = boundedLimit(options.limit);
  const scope = directoryScope(currentUser, users, { mine: mineOnly });
  const result = await db.prepare(`SELECT * FROM absence_requests WHERE ${scope.clause} ORDER BY created_at DESC LIMIT ?`)
    .bind(...scope.bindings, limit).all();
  const requests = (result.results || [])
    .map((row) => requestFromRow(row))
    .filter(Boolean)
    .filter((request) => (
      mineOnly
        ? sameId(currentUser?.id, request.employeeId)
        : visibleToUser(currentUser, request, users)
    ))
    .map((request) => requestForViewer(currentUser, request, users));

  return requests;
}

export async function listPendingAbsenceRequests(env, users, currentUser, options = {}) {
  const db = absenceDatabase(env, true);
  const managerId = cleanString(options.managerId);
  const limit = boundedLimit(options.limit);
  const scope = directoryScope(currentUser, users, { approval: true, managerId });
  const result = await db
    .prepare(`
      SELECT *
      FROM absence_requests
      WHERE status IN ('pending', 'pending_approval')
        AND ${scope.clause}
      ORDER BY submitted_at ASC, created_at ASC
      LIMIT ?
    `)
    .bind(...scope.bindings, limit)
    .all();
  const requests = (result.results || [])
    .map((row) => requestFromRow(row))
    .filter(Boolean)
    .filter((request) => visibleToUser(currentUser, request, users))
    .filter((request) => canApproveRequest(currentUser, request, users))
    .map((request) => requestForViewer(currentUser, request, users));

  return requests;
}

export async function listEmployeeAvailabilityForSarlota(env, options = {}) {
  const db = absenceDatabase(env, true);
  const date = dateValue(options.date) || new Date().toISOString().slice(0, 10);
  const userIds = new Set((Array.isArray(options.userIds) ? options.userIds : [])
    .map((value) => cleanString(value).toLowerCase())
    .filter(Boolean));
  const userScope = userIds.size ? "AND lower(employee_id) IN (SELECT value FROM json_each(?))" : "";
  const result = await db.prepare(`
    SELECT employee_id, type, date_from, date_to
    FROM absence_requests
    WHERE status IN ('approved', 'recorded')
      AND date_from <= ?
      AND date_to >= ?
      ${userScope}
    ORDER BY date_from ASC, created_at ASC
    LIMIT 300
  `).bind(date, date, ...(userIds.size ? [JSON.stringify([...userIds])] : [])).all();

  if (result?.success === false || !Array.isArray(result?.results) || result.results.length >= 300) {
    throw new AbsenceRequestStoreError("Pracovní dostupnost se nepodařilo načíst.", 503, "absence_availability_unavailable");
  }

  return result.results
    .map((row) => ({
      employeeId: cleanString(row.employee_id),
      availability: cleanString(row.type) === "vacation" ? "vacation" : "unavailable",
      label: cleanString(row.type) === "vacation" ? "Dovolená" : "Mimo pracoviště",
      dateFrom: dateValue(row.date_from),
      dateTo: dateValue(row.date_to)
    }))
    .filter((item) => item.employeeId && (!userIds.size || userIds.has(item.employeeId.toLowerCase())));
}

export async function getAbsenceRequestRecord(env, users, currentUser, requestId) {
  const db = absenceDatabase(env, true);
  const request = await requestById(env, db, requestId);

  if (!request) {
    throw new AbsenceRequestStoreError("Žádost nebyla nalezena.", 404, "absence_request_not_found");
  }

  if (!visibleToUser(currentUser, request, users)) {
    throw new AbsenceRequestStoreError("Nemáte oprávnění zobrazit tuto žádost.", 403, "absence_request_forbidden");
  }

  if (canViewAllAbsenceRequests(currentUser) || sameId(currentUser?.id, request.employeeId)) {
    request.history = await historyForRequest(env, requestId);
  }
  return requestForViewer(currentUser, request, users);
}

export async function createAbsenceRequestRecord(env, users, currentUser, input) {
  const db = absenceDatabase(env, true);
  const request = normalizeInput(input, users, currentUser);
  const columns = await absenceRequestColumns(db);
  const canWriteDoctorHours = hasDoctorHoursColumns(columns);

  if (request.unit === "hours" && !canWriteDoctorHours) {
    throw new AbsenceRequestStoreError("Úložiště hodin lékaře není připravené.", 503, "absence_doctor_hours_schema_missing");
  }

  const optionalDoctorColumns = canWriteDoctorHours
    ? `
        unit,
        start_time,
        end_time,
        hours,
      `
    : "";
  const optionalDoctorPlaceholders = canWriteDoctorHours ? "?, ?, ?, ?," : "";
  const optionalDoctorValues = canWriteDoctorHours
    ? [
        request.unit,
        nullableString(request.startTime),
        nullableString(request.endTime),
        request.hours || null
      ]
    : [];

  await db
    .prepare(`
      INSERT INTO absence_requests (
        id,
        employee_id,
        employee_name,
        employee_email,
        employee_phone,
        type,
        date_from,
        date_to,
        half_day,
        ${optionalDoctorColumns}
        note,
        status,
        days_count,
        manager_id,
        manager_name,
        manager_email,
        manager_phone,
        approver_user_id,
        approver_id,
        approver_name,
        submitted_at,
        approved_at,
        rejected_at,
        rejection_reason,
        reminder_sent_at,
        department,
        team,
        created_by_user_id,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${optionalDoctorPlaceholders} ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(
      request.id,
      request.employeeId,
      request.employeeName,
      nullableString(request.employeeEmail),
      nullableString(request.employeePhone),
      request.type,
      request.dateFrom,
      request.dateTo || request.dateFrom,
      request.halfDay ? 1 : 0,
      ...optionalDoctorValues,
      nullableString(request.note),
      request.status,
      request.daysCount,
      nullableString(request.managerId),
      nullableString(request.managerName),
      nullableString(request.managerEmail),
      nullableString(request.managerPhone),
      nullableString(request.managerId),
      null,
      null,
      request.submittedAt,
      null,
      null,
      null,
      null,
      nullableString(request.department),
      nullableString(request.team),
      request.createdByUserId,
      request.createdAt,
      request.updatedAt
    )
    .run();

  const historyResult = await appendHistorySafely(
    env,
    request.id,
    "draft",
    request.status,
    currentUser,
    request.note,
    request.createdAt
  );

  return requestForViewer(currentUser, {
    ...request,
    typeLabel: TYPE_LABELS[request.type],
    statusLabel: STATUS_LABELS[request.status],
    dateTo: request.dateTo || addDays(request.dateFrom, 0),
    history: await historyForRequest(env, request.id),
    historyStatus: historyResult.ok ? "ok" : "warning"
  }, users);
}

export async function approveAbsenceRequestRecord(env, users, currentUser, requestId, input = {}) {
  const db = absenceDatabase(env, true);
  const request = await requestById(env, db, requestId);

  if (!request) {
    throw new AbsenceRequestStoreError("Žádost nebyla nalezena.", 404, "absence_request_not_found");
  }

  if (!canApproveRequest(currentUser, request, users)) {
    throw new AbsenceRequestStoreError("Nemáte oprávnění schválit tuto žádost.", 403, "absence_approve_forbidden");
  }

  const now = isoNow();
  const updated = await db
    .prepare(`
      UPDATE absence_requests
      SET status = 'approved',
          approver_id = ?,
          approver_user_id = ?,
          approver_name = ?,
          approved_at = ?,
          rejected_at = NULL,
          rejection_reason = NULL,
          updated_at = ?
      WHERE id = ? AND status IN ('pending', 'pending_approval')
    `)
    .bind(
      currentUser?.id || cleanString(input?.approvedByUserId),
      currentUser?.id || cleanString(input?.approvedByUserId),
      currentUser?.name || currentUser?.email || "",
      now,
      now,
      request.id
    )
    .run();

  if (updated?.meta?.changes === 0) {
    throw new AbsenceRequestStoreError("Žádost již zpracoval jiný uživatel. Obnovte seznam.", 409, "absence_request_conflict");
  }

  await appendHistorySafely(
    env,
    request.id,
    request.status,
    "approved",
    currentUser,
    cleanString(input?.note) || "Schváleno.",
    now
  );
  return getAbsenceRequestRecord(env, users, currentUser, request.id);
}

export async function rejectAbsenceRequestRecord(env, users, currentUser, requestId, input = {}) {
  const db = absenceDatabase(env, true);
  const request = await requestById(env, db, requestId);

  if (!request) {
    throw new AbsenceRequestStoreError("Žádost nebyla nalezena.", 404, "absence_request_not_found");
  }

  if (!canApproveRequest(currentUser, request, users)) {
    throw new AbsenceRequestStoreError("Nemáte oprávnění zamítnout tuto žádost.", 403, "absence_reject_forbidden");
  }

  const reason = cleanString(input?.reason);
  const now = isoNow();
  const updated = await db
    .prepare(`
      UPDATE absence_requests
      SET status = 'rejected',
          approver_id = ?,
          approver_user_id = ?,
          approver_name = ?,
          approved_at = NULL,
          rejected_at = ?,
          rejection_reason = ?,
          updated_at = ?
      WHERE id = ? AND status IN ('pending', 'pending_approval')
    `)
    .bind(
      currentUser?.id || cleanString(input?.rejectedByUserId),
      currentUser?.id || cleanString(input?.rejectedByUserId),
      currentUser?.name || currentUser?.email || "",
      now,
      nullableString(reason),
      now,
      request.id
    )
    .run();

  if (updated?.meta?.changes === 0) {
    throw new AbsenceRequestStoreError("Žádost již zpracoval jiný uživatel. Obnovte seznam.", 409, "absence_request_conflict");
  }

  await appendHistorySafely(
    env,
    request.id,
    request.status,
    "rejected",
    currentUser,
    reason || "Zamítnuto.",
    now
  );
  return getAbsenceRequestRecord(env, users, currentUser, request.id);
}

export async function cancelAbsenceRequestRecord(env, users, currentUser, requestId) {
  const db = absenceDatabase(env, true);
  const request = await requestById(env, db, requestId, true);

  if (!request) {
    throw new AbsenceRequestStoreError("Žádost nebyla nalezena.", 404, "absence_request_not_found");
  }

  if (!sameId(currentUser?.id, request.employeeId) && !canCreateForOtherEmployee(currentUser)) {
    throw new AbsenceRequestStoreError("Nemáte oprávnění zrušit tuto žádost.", 403, "absence_cancel_forbidden");
  }

  if (request.status !== "pending_approval" && request.status !== "draft") {
    throw new AbsenceRequestStoreError("Tuto žádost už nejde zrušit.", 400, "absence_cancel_invalid_status");
  }

  if (!canCancelRequest(currentUser, request)) {
    throw new AbsenceRequestStoreError("Nemáte oprávnění zrušit tuto žádost.", 403, "absence_cancel_forbidden");
  }

  const now = isoNow();
  const updated = await db
    .prepare("UPDATE absence_requests SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('pending', 'pending_approval', 'draft')")
    .bind(now, request.id)
    .run();
  if (updated?.meta?.changes === 0) {
    throw new AbsenceRequestStoreError("Žádost již zpracoval jiný uživatel. Obnovte seznam.", 409, "absence_request_conflict");
  }
  await appendHistorySafely(
    env,
    request.id,
    request.status,
    "cancelled",
    currentUser,
    "Zrušeno uživatelem.",
    now
  );
  return getAbsenceRequestRecord(env, users, currentUser, request.id);
}

export async function markAbsenceReminderSent(env, requestId) {
  const db = absenceDatabase(env, true);
  const now = isoNow();
  await db
    .prepare("UPDATE absence_requests SET reminder_sent_at = ?, updated_at = ? WHERE id = ?")
    .bind(now, now, requestId)
    .run();
  return requestById(env, db, requestId, true);
}

export async function listAbsenceRequestsForReminder(env, options = {}) {
  const db = absenceDatabase(env, true);
  const hours = Math.max(1, Number(options.hours || 24));
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const result = await db
    .prepare(`
      SELECT *
      FROM absence_requests
      WHERE status IN ('pending', 'pending_approval')
        AND submitted_at <= ?
        AND (reminder_sent_at IS NULL OR reminder_sent_at <= ?)
      ORDER BY submitted_at ASC
      LIMIT 100
    `)
    .bind(cutoff, cutoff)
    .all();

  return (result.results || []).map((row) => requestFromRow(row)).filter(Boolean);
}

export async function employeeAbsenceDetail(env, users, currentUser, employeeId) {
  const db = absenceDatabase(env, true);
  const result = await db
    .prepare("SELECT * FROM absence_requests WHERE lower(employee_id) = lower(?) ORDER BY created_at DESC LIMIT 50")
    .bind(employeeId)
    .all();
  const items = (result.results || [])
    .map((row) => requestFromRow(row))
    .filter(Boolean)
    .filter((request) => visibleToUser(currentUser, request, users));

  const histories = [];
  const privateDetails = canViewAllAbsenceRequests(currentUser) || sameId(currentUser?.id, employeeId);
  for (const item of privateDetails ? items.slice(0, 20) : []) {
    histories.push(...(await historyForRequest(env, item.id)));
  }

  const year = new Date().getFullYear();
  const sickDaysCurrentYear = items
    .filter((item) => item.type === "sick" && item.dateFrom.startsWith(`${year}-`))
    .reduce((sum, item) => sum + Number(item.daysCount || 0), 0);
  const active = items.find((item) => ["pending_approval", "approved", "recorded"].includes(item.status));

  return {
    status: active?.statusLabel || "v práci",
    ...(privateDetails ? { sickDaysCurrentYear } : {}),
    lastAbsenceDate: items[0]?.dateFrom || "",
    items: items.map((request) => requestForViewer(currentUser, request, users)),
    history: histories.sort((a, b) => String(b.changedAt).localeCompare(String(a.changedAt))),
    note: items.length ? "Historie nepřítomností je načtená z cloud API." : "Zatím tu nejsou žádné žádosti."
  };
}

export const __test = Object.freeze({
  appendHistorySafely
});
