import { getUsers, json, readJson, requireUserPermission } from "../../../_lib/auth.js";
import {
  AbsenceRequestStoreError,
  absenceRequestForNotification,
  approveAbsenceRequestRecord
} from "../../../_lib/absence-requests-store.js";
import { sendAbsenceApprovalRcsNotification } from "../../../_lib/notification-service.js";

function requestId(request, params) {
  return decodeURIComponent(String(params?.id || new URL(request.url).pathname.split("/").at(-2) || "")).trim();
}

function absenceRequestError(error) {
  if (error instanceof AbsenceRequestStoreError) {
    return json({ error: error.message, code: error.code, apiStatus: "waiting" }, error.status);
  }

  console.error("absence_request.approve_failed", { message: error.message });
  return json({ error: "Žádost se nepodařilo schválit.", apiStatus: "waiting" }, 500);
}

export async function onRequestPost({ request, env, params }) {
  const { user, response } = await requireUserPermission(env, request, "absence", "approve");

  if (response) {
    return response;
  }

  try {
    const users = await getUsers(env);
    const payload = await readJson(request);
    const absenceRequest = await approveAbsenceRequestRecord(env, users, user, requestId(request, params), payload);
    const notification = await sendAbsenceApprovalRcsNotification(env, absenceRequestForNotification(absenceRequest, users));
    return json({ request: absenceRequest, notification, apiStatus: "ready" });
  } catch (error) {
    return absenceRequestError(error);
  }
}
