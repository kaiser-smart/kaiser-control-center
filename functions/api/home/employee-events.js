import { json, requireUserPermission } from "../../_lib/auth.js";
import { EmployeeEventsError, listEmployeeEvents } from "../../_lib/employee-events-store.js";

const headers = { "Cache-Control": "private, no-store" };
function privateResponse(response) {
  const result = new Response(response.body, response);
  result.headers.set("Cache-Control", "private, no-store");
  return result;
}

// Test time is injected only into the factory, never accepted from HTTP/env.
export function createEmployeeEventsHandler({ now = () => new Date() } = {}) {
  return async function ({ request, env }) {
    try {
      const access = await requireUserPermission(env, request, "absence", "view", { includeDirectory: true });
      if (access.response) return privateResponse(access.response);
      const params = new URL(request.url).searchParams;
      if ([...params.keys()].some(name => name !== "cursor") || params.getAll("cursor").length > 1) {
        return json({ error: "Neplatné parametry přehledu.", code: "invalid_query" }, 400, headers);
      }
      const result = await listEmployeeEvents(env, access, { now: now(), cursor: params.get("cursor") || "" });
      return json(result, 200, headers);
    } catch (error) {
      const known = error instanceof EmployeeEventsError;
      return json({ error: known ? error.message : "Aktuality se nepodařilo načíst.", code: known ? error.code : "employee_events_unavailable" }, known ? error.status : 503, headers);
    }
  };
}

const handleGet = createEmployeeEventsHandler();
export function onRequest(context) {
  if (context.request.method === "GET") return handleGet(context);
  return json({ error: "Metoda není podporovaná." }, 405, { ...headers, Allow: "GET" });
}
