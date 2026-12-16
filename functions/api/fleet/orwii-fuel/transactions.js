import { json, requireUserPermission } from "../../../_lib/auth.js";
import { FuelReadError, readOrwiiFuelTransactions } from "../../../_lib/orwii-fuel-read-model.js";

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "fleet", "view");
  if (response) return response;
  try {
    const params = new URL(request.url).searchParams;
    const options = Object.fromEntries(["period", "search", "status", "fuelType", "limit", "offset", "cursor"].filter(key => params.has(key)).map(key => [key, params.get(key)]));
    return json(await readOrwiiFuelTransactions(env, { period: "all", ...options }));
  } catch (error) {
    if (error instanceof FuelReadError) return json({ error: error.message, code: error.code, apiStatus: "waiting" }, error.status);
    return json({ error: "Historii tankování se nepodařilo načíst.", code: "orwii_read_failed", apiStatus: "waiting" }, 503);
  }
}
