import { currentUser, json } from "../../../_lib/auth.js";
import { hasPermission } from "../../../../src/permissions.js";
import { canViewCentralNotifications } from "../../../_lib/notifications-store.js";
import {
  NotificationReviewError,
  readNotificationReview,
  readNotificationReviewPatch,
  updateNotificationReview
} from "../../../_lib/notification-review-store.js";

async function authorizedUser(env, request, write = false) {
  let user;
  try { user = await currentUser(env, request, { strict: true }); }
  catch { throw new NotificationReviewError("Adresář uživatelů není dostupný.", 503); }
  if (!user) throw new NotificationReviewError("Nepřihlášeno.", 401);
  if (!hasPermission(user, "reports", "view") || !canViewCentralNotifications(user)
      || (write && !hasPermission(user, "reports", "edit"))) {
    throw new NotificationReviewError("Nemáte oprávnění ke kontrole oznámení.", 403);
  }
  return user;
}

function reviewError(error) {
  if (error instanceof NotificationReviewError || error?.code === "database_binding_missing") {
    return json({ error: error.message, apiStatus: "waiting" }, error.status);
  }
  console.error("notifications.review_failed", { name: error?.name });
  return json({ error: "Kontrolu oznámení se nepodařilo zpracovat.", apiStatus: "waiting" }, 500);
}

export async function onRequestGet({ env, request, params }) {
  try {
    const user = await authorizedUser(env, request);
    return json({ review: await readNotificationReview(env, params.id, user.id), apiStatus: "ready" });
  } catch (error) {
    return reviewError(error);
  }
}

export async function onRequestPatch({ env, request, params }) {
  try {
    await authorizedUser(env, request, true);
    const body = await readNotificationReviewPatch(request);
    // Recheck the live directory after reading the body and before any mutation.
    const user = await authorizedUser(env, request, true);
    const review = await updateNotificationReview(env, params.id, user.id, body);
    return json({ review, apiStatus: "ready" });
  } catch (error) {
    return reviewError(error);
  }
}
