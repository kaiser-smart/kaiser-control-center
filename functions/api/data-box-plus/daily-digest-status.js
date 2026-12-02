import { json, requireUserPermission } from "../../_lib/auth.js";
import { dataBoxDailyDigestStatus } from "../../_lib/data-box-daily-digest.js";

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "data-box-plus", "manage");
  if (response) return response;
  try {
    return json(await dataBoxDailyDigestStatus(env));
  } catch {
    return json({ error: "Stav denního přehledu není dostupný.", code: "digest_status_unavailable" }, 503);
  }
}
