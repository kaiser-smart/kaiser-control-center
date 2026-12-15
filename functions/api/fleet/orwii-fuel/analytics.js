import { json, requireUserPermission } from "../../../_lib/auth.js";
import { getOrwiiFuelAnalytics, OrwiiFuelStoreError } from "../../../_lib/orwii-fuel-store.js";
import { FuelReadError } from "../../../_lib/orwii-fuel-read-model.js";
import { hasPermission } from "../../../../src/permissions.js";

export async function onRequestGet({ request, env }) {
  const { user, response } = await requireUserPermission(env, request, "fleet", "view");
  if (response) return response;
  try {
    const params = new URL(request.url).searchParams;
    const options = Object.fromEntries(["period", "search", "status", "fuelType", "limit", "offset", "cursor"].filter(key => params.has(key)).map(key => [key, params.get(key)]));
    return json(await getOrwiiFuelAnalytics(env, { ...options, includePerson: hasPermission(user, "*", "*") }));
  } catch (error) {
    if (error instanceof OrwiiFuelStoreError || error instanceof FuelReadError) {
      return json({ error: error.message, code: error.code, apiStatus: "waiting" }, error.status);
    }
    console.error("fleet.orwii_analytics_failed", { code: "orwii_read_failed" });
    return json({ error: "Statistiky tankování se nepodařilo načíst.", apiStatus: "waiting" }, 500);
  }
}
