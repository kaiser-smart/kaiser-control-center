import { json, requireUserPermission } from "../../../_lib/auth.js";
import { exportOrwiiFuelCsv, FuelReadError } from "../../../_lib/orwii-fuel-read-model.js";

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "fleet", "export");
  if (response) return response;
  try {
    const params = new URL(request.url).searchParams;
    const options = Object.fromEntries(["period", "search", "status", "fuelType", "snapshot"].filter(key => params.has(key)).map(key => [key, params.get(key)]));
    const result = await exportOrwiiFuelCsv(env, options);
    return new Response(result.csv, { headers: {
      "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="ORWII-tankovani.csv"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Export-Row-Count": String(result.count), "X-Data-Snapshot": result.snapshot
    } });
  } catch (error) {
    if (error instanceof FuelReadError) return json({ error: error.message, code: error.code }, error.status);
    return json({ error: "Úplný export se nepodařilo připravit.", code: "orwii_export_failed" }, 503);
  }
}
