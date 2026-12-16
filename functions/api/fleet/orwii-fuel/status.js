import { json, requireUserPermission } from "../../../_lib/auth.js";
import { orwiiFuelStatus } from "../../../_lib/orwii-fuel-store.js";
import { readOrwiiFuelHealth } from "../../../_lib/orwii-fuel-read-model.js";
import { readOrwiiHistoryReviewStatus } from "../../../_lib/orwii-history-review.js";
export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "fleet", "view");
  if (response) return response;
  try {
    const [freshness, historyReview] = await Promise.all([readOrwiiFuelHealth(env), readOrwiiHistoryReviewStatus(env)]);
    return json({ ...orwiiFuelStatus(env), freshness, historyReview });
  }
  catch { return json({ apiStatus: "waiting", error: "Stav importu se nepodařilo ověřit.", code: "orwii_health_unavailable" }, 503); }
}
