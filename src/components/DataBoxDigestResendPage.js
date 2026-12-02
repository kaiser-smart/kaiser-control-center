import { hasPermission } from "../permissions.js";
import { openDataBoxDigestResend, syncDataBoxDigestResend } from "./DataBoxDigestResend.js";

const ENDPOINT = "/api/data-box-plus/daily-digest-resend";
const STATUS_PATH = /^\/api\/data-box-plus\/daily-digest-resend\?requestId=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Cookie-authenticated API for this page only; errors retain the server's attempt state. */
export function createDataBoxDigestResendPageApi({ fetcher = globalThis.fetch, onAccessDenied = () => {} } = {}) {
  return async function apiJson(path, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const allowed = method === "GET" && (path === "/api/me" || path === ENDPOINT || STATUS_PATH.test(path))
      || method === "POST" && path === ENDPOINT && typeof options.body === "string";
    if (!allowed) throw new Error("Nepodporovaný požadavek přehledu.");
    const response = await fetcher(path, {
      method, credentials: "include", mode: "same-origin", redirect: "error", cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      ...(method === "POST" ? { body: options.body } : {}), signal: options.signal
    });
    const data = await response.json().catch(() => ({}));
    const payload = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) onAccessDenied(response.status);
      const error = new Error(payload.error || "Požadavek se nepodařilo dokončit.");
      error.payload = payload; error.status = response.status;
      throw error;
    }
    return payload;
  };
}

export function mountDataBoxDigestResendPage(root, {
  fetcher = globalThis.fetch, openReview = openDataBoxDigestResend,
  syncReview = syncDataBoxDigestResend, now = Date.now
} = {}) {
  const status = root.querySelector("[data-digest-page-status]");
  const openButton = root.querySelector("[data-digest-page-open]");
  const retryButton = root.querySelector("[data-digest-page-retry]");
  const view = root.ownerDocument?.defaultView;
  let checking = false;
  let disposed = false;
  let ownerId = null;
  let sessionRequest = null;

  function denyAccess(code) {
    if (disposed) return;
    ownerId = null;
    syncReview({ ownerId: null, active: false });
    openButton.disabled = true;
    retryButton.hidden = false;
    status.dataset.error = "true";
    status.textContent = code === 401
      ? "Nejprve se přihlaste v datových schránkách a potom zde ověřte přihlášení."
      : code === 403
        ? "Pro opětovné odeslání potřebujete oprávnění ke správě datových schránek."
        : "Přihlášení se nepodařilo ověřit. Zkuste ověření znovu.";
  }

  const apiJson = createDataBoxDigestResendPageApi({ fetcher, onAccessDenied: denyAccess });

  async function checkSession(open = false) {
    if (disposed || checking) return;
    checking = true; openButton.disabled = true; retryButton.disabled = true;
    const request = new AbortController(); sessionRequest = request;
    const timeout = setTimeout(() => request.abort(), 15000);
    status.textContent = "Ověřuji přihlášení…";
    status.dataset.error = "false";
    try {
      const { user, sessionExpiresAt } = await apiJson("/api/me", { signal: request.signal });
      if (disposed || request !== sessionRequest) return;
      if (!user?.id || !Number.isFinite(sessionExpiresAt) || sessionExpiresAt <= now()) {
        denyAccess(401); return;
      }
      if (!hasPermission(user, "data-box-plus", "manage")) { denyAccess(403); return; }
      ownerId = String(user.id);
      syncReview({ ownerId, active: true });
      status.textContent = "Přihlášení je ověřené. Můžete otevřít přehled ke kontrole.";
      retryButton.hidden = true;
      if (open) await openReview({ apiJson, ownerId, themeStyle: "--module-accent:#a3ca30;--module-accent-dark:#42504a" });
    } catch (error) {
      if (!disposed && request === sessionRequest) denyAccess(error.status);
    } finally {
      clearTimeout(timeout);
      if (request === sessionRequest) {
        sessionRequest = null; checking = false;
        if (!disposed) { openButton.disabled = !ownerId; retryButton.disabled = false; }
      }
    }
  }

  const onOpen = () => checkSession(true);
  const onRetry = () => checkSession();
  const onHide = () => {
    sessionRequest?.abort(); sessionRequest = null; checking = false;
    ownerId = null; openButton.disabled = true; syncReview({ ownerId: null, active: false });
  };
  const onShow = (event) => { if (event.persisted) void checkSession(); };
  openButton.addEventListener("click", onOpen);
  retryButton.addEventListener("click", onRetry);
  view?.addEventListener("pagehide", onHide);
  view?.addEventListener("pageshow", onShow);

  return {
    ready: checkSession(),
    dispose() {
      disposed = true; onHide();
      openButton.removeEventListener("click", onOpen);
      retryButton.removeEventListener("click", onRetry);
      view?.removeEventListener("pagehide", onHide);
      view?.removeEventListener("pageshow", onShow);
    }
  };
}
