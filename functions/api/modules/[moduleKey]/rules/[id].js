import { moduleAdministrationReadResponse } from "../../../../_lib/module-rules-access.js";
import { json, readJson, requireUserPermission } from "../../../../_lib/auth.js";
import {
  ModuleRulesStoreError,
  getModuleRule,
  normalizeModuleRuleModuleKey,
  updateModuleRule
} from "../../../../_lib/module-rules-store.js";
import { isImmutableRcsSmsAutopilotRule } from "../../../../_lib/rcs-sms-autopilot-rule-guard.js";

function routeParams(request, params) {
  const parts = new URL(request.url).pathname.split("/").filter(Boolean);
  return {
    moduleKey: normalizeModuleRuleModuleKey(params?.moduleKey || parts.at(-3)),
    id: decodeURIComponent(String(params?.id || parts.at(-1) || "")).trim()
  };
}

function moduleRulesError(error) {
  if (error instanceof ModuleRulesStoreError) {
    return json({ error: error.message, code: error.code, apiStatus: "waiting" }, error.status);
  }

  console.error("module_rules.detail_api_failed", { message: error.message });
  return json({ error: "Pravidlo nebo automatizace se teď nepodařilo načíst nebo uložit.", apiStatus: "waiting" }, 500);
}

function moduleRulesReadOnlyPilotResponse(route) {
  if (isImmutableRcsSmsAutopilotRule(route.moduleKey, route.id)) {
    return json({
      error: "Pevné bezpečnostní pravidlo RCS/SMS Autopilota nelze měnit.",
      apiStatus: "ready"
    }, 403);
  }

  if (!["collection-routes", "receivables", "self-repair"].includes(route.moduleKey)) {
    return null;
  }

  const moduleName = route.moduleKey === "receivables"
    ? "Pohledávky"
    : route.moduleKey === "self-repair"
      ? "Samoopravy"
      : "Trasy svozu";
  return json({
    error: `${moduleName} jsou v bezpečném dry-run režimu. Pravidla ani automatizace se teď nesmí měnit.`,
    apiStatus: "ready"
  }, 403);
}

export async function onRequestGet({ request, env, params }) {
  let route = null;
  try {
    route = routeParams(request, params);
  } catch (error) {
    return moduleRulesError(error);
  }

  const { user, response } = await requireUserPermission(env, request, route.moduleKey, "view");
  if (response) {
    return response;
  }
  const scopeResponse = moduleAdministrationReadResponse(user);
  if (scopeResponse) return scopeResponse;

  try {
    const rule = await getModuleRule(env, route.moduleKey, route.id);
    return json({ rule, apiStatus: "ready" });
  } catch (error) {
    return moduleRulesError(error);
  }
}

export async function onRequestPatch({ request, env, params }) {
  let route = null;
  try {
    route = routeParams(request, params);
  } catch (error) {
    return moduleRulesError(error);
  }

  const { user, response } = await requireUserPermission(env, request, route.moduleKey, "manage");
  if (response) {
    return response;
  }

  const readOnlyPilotResponse = moduleRulesReadOnlyPilotResponse(route);
  if (readOnlyPilotResponse) {
    return readOnlyPilotResponse;
  }

  try {
    const rule = await updateModuleRule(env, route.moduleKey, route.id, await readJson(request), user);
    return json({ rule, apiStatus: "ready" });
  } catch (error) {
    return moduleRulesError(error);
  }
}
