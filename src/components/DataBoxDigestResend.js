const ENDPOINT = "/api/data-box-plus/daily-digest-resend";
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));

export function dataBoxDigestResendCanSend(state) {
  return Boolean(state.ready && !state.loading && !state.sending && !state.uncertain
    && state.source?.id && state.source.periodLabel && state.source.subject
    && emailPattern.test(state.sender?.email || "")
    && state.recipients?.length === 5 && state.recipients.every((email) => emailPattern.test(email))
    && new Set(state.recipients.map((email) => email.toLowerCase())).size === 5
    && Number.isInteger(state.review?.messageCount) && Number.isInteger(state.review?.mailboxCount)
    && (!state.request || (state.request.canRetry === true && !state.request.providerAccepted
      && ["failed", "composing"].includes(state.request.status))));
}

/** A compose/review controller only. POST is reachable solely through submit(). */
export function createDataBoxDigestResendController({ apiJson, onChange = () => {}, createRequestId = () => crypto.randomUUID() }) {
  const state = { ready: false, source: null, sender: null, recipients: [], review: null, request: null,
    requestId: "", loading: false, sending: false, uncertain: false, error: "", message: "" };
  let disposed = false;
  const snapshot = () => structuredClone(state);
  const notify = () => { if (!disposed) onChange(snapshot()); };

  async function call(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 55000);
    try { return await apiJson(path, { ...options, signal: controller.signal, cache: "no-store" }); }
    finally { clearTimeout(timeout); }
  }

  function applyRequest(request) {
    state.request = request;
    if (request?.requestId) state.requestId = request.requestId;
  }

  async function load({ lean = false } = {}) {
    if (disposed || state.loading || state.sending) return snapshot();
    state.loading = true; state.ready = false; state.error = ""; notify();
    try {
      const query = lean && state.requestId ? `?requestId=${encodeURIComponent(state.requestId)}` : "";
      const data = await call(`${ENDPOINT}${query}`, { method: "GET" });
      if (disposed) return snapshot();
      // The lean status response does not replace the already reviewed content.
      if (!query) {
        if (state.source?.id && state.source.id !== data.source?.id) state.requestId = "";
        state.source = data.source || null;
        state.sender = data.sender || null;
        state.recipients = Array.isArray(data.recipients) ? data.recipients : [];
        state.review = data.review || null;
      }
      applyRequest(data.request || null);
      state.ready = data.ready === true && (!query || !data.source?.id || data.source.id === state.source?.id);
      state.message = String(data.message || "");
      state.uncertain = false;
    } catch {
      if (!disposed) state.error = "Přehled nebo stav odeslání se nepodařilo načíst. Zkuste ověřit stav znovu.";
    } finally { state.loading = false; notify(); }
    return snapshot();
  }

  async function submit() {
    if (disposed || !dataBoxDigestResendCanSend(state)) return snapshot();
    state.requestId ||= createRequestId();
    state.sending = true; state.ready = false; state.error = ""; notify();
    try {
      const data = await call(ENDPOINT, { method: "POST", body: JSON.stringify({
        sourceRunId: state.source.id, requestId: state.requestId, confirmed: true
      }) });
      if (disposed) return snapshot();
      if (!data.request?.requestId) throw new Error("Unconfirmed result");
      applyRequest(data.request);
      state.uncertain = false;
    } catch (error) {
      if (!disposed) {
        if (error.payload?.request?.requestId) applyRequest(error.payload.request);
        else state.uncertain = true;
        state.error = "Odeslání se nepodařilo potvrdit. Nejprve ověřte jeho stav.";
      }
    } finally { state.sending = false; notify(); }
    return snapshot();
  }

  return { getState: snapshot, open: () => load(), refresh: () => load({ lean: true }), submit,
    dispose: () => { disposed = true; } };
}

function resultText(state) {
  if (state.loading) return "";
  if (state.sending) return "Přehled se připravuje a odesílá…";
  if (state.request?.providerAccepted || state.request?.status === "accepted") return "Poskytovatel e-mail přijal. Doručení do schránek zatím není potvrzené.";
  if (state.uncertain || state.request?.status === "unknown") return "Výsledek odeslání zatím nelze potvrdit. Ověřte stav; další kopie se nyní neposílá.";
  if (state.request?.canRetry) return "Předchozí pokus skončil před odesláním. Po ověření údajů jej můžete znovu potvrdit.";
  if (["composing", "sending"].includes(state.request?.status)) return "Přehled se zpracovává. Za chvíli ověřte výsledek.";
  if (state.request?.status === "failed") return "Přehled se nepodařilo odeslat. Tento pokus se automaticky neopakuje.";
  if (state.ready) return "Zkontrolujte příjemce a období přehledu.";
  return state.message;
}

export function dataBoxDigestResendMarkup(state) {
  const source = state.source;
  const sender = state.sender;
  const request = state.request;
  const result = resultText(state);
  const busy = state.loading || state.sending;
  return `<div class="ds-plus-detail-overlay" style="z-index:110" role="presentation">
    <button class="ds-plus-detail-backdrop" type="button" tabindex="-1" data-digest-resend-close aria-label="Zavřít přehled"></button>
    <section class="ds-plus-detail" style="max-width:680px" role="dialog" aria-modal="true" aria-labelledby="ds-digest-resend-title" tabindex="-1">
      <div class="ds-plus-detail__head"><div><span>Denní přehled datových schránek</span><h2 id="ds-digest-resend-title">Odeslat přehled znovu</h2></div>
        <button class="secondary-link" type="button" data-digest-resend-close>Zavřít</button></div>
      <div class="ds-plus-detail__body">
        <p>Dnešní přehled můžete jednou odeslat znovu. Zprávy budou obsahovat tlačítko Přeposlat.</p>
        ${state.loading ? '<p role="status">Načítám přehled a stav odeslání…</p>' : ""}
        ${source ? `<section class="ds-plus-detail-section"><dl>
          <dt>Období původního přehledu</dt><dd>${escapeHtml(source.periodLabel)}</dd>
          <dt>Předmět</dt><dd style="overflow-wrap:anywhere">${escapeHtml(source.subject)}</dd>
          <dt>Odesílatel</dt><dd style="overflow-wrap:anywhere">${escapeHtml(sender?.name)} &lt;${escapeHtml(sender?.email)}&gt;</dd>
          </dl>${state.review ? `<p>${escapeHtml(state.review.messageCount)} datových zpráv · ${escapeHtml(state.review.mailboxCount)} schránek</p>` : ""}</section>` : ""}
        ${state.recipients.length ? `<section class="ds-plus-detail-section"><h3>Příjemci (${state.recipients.length})</h3>
          <ul style="overflow-wrap:anywhere">${state.recipients.map((email) => `<li>${escapeHtml(email)}</li>`).join("")}</ul></section>` : ""}
        ${state.review?.warnings?.length ? `<section class="ds-plus-detail-section ds-plus-detail-section--warning"><h3>Upozornění k úplnosti přehledu</h3><ul>${state.review.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul></section>` : ""}
        ${result ? `<p class="ds-plus-notice" role="status">${escapeHtml(result)}</p>` : ""}
        ${state.error ? `<p class="ds-plus-notice" role="alert">${escapeHtml(state.error)}</p>` : ""}
        <div class="ds-plus-detail__head-actions">
          <button class="secondary-action" type="button" data-digest-resend-refresh ${busy ? "disabled" : ""}>Ověřit stav</button>
          <button class="primary-action" type="button" data-digest-resend-submit ${dataBoxDigestResendCanSend(state) ? "" : "disabled"}>${state.sending ? "Odesílám…" : "Odeslat znovu"}</button>
        </div>
        ${request?.providerAccepted ? "" : '<small>Odeslání proběhne až po potvrzení tlačítkem Odeslat znovu.</small>'}
      </div>
    </section>
  </div>`;
}

let owner = null;
let controller = null;
let host = null;
let previousFocus = null;
let background = null;
let previousInert = false;

function closeDialog() {
  host?.remove(); host = null;
  if (background) background.inert = previousInert;
  background = null;
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  previousFocus = null;
}

function paint(state) {
  if (!host?.isConnected) return;
  const focusedAction = document.activeElement?.closest("[data-digest-resend-submit],[data-digest-resend-refresh],[data-digest-resend-close]")?.getAttributeNames().find((name) => name.startsWith("data-digest-resend-"));
  host.innerHTML = dataBoxDigestResendMarkup(state);
  const target = focusedAction && host.querySelector(`[${focusedAction}]:not([disabled])`);
  (target || host.querySelector('[role="dialog"]'))?.focus({ preventScroll: true });
}

export function syncDataBoxDigestResend({ ownerId, active }) {
  if (owner !== ownerId) {
    closeDialog(); controller?.dispose(); controller = null; owner = ownerId || null;
  } else if (!active) closeDialog();
}

export async function openDataBoxDigestResend({ apiJson, ownerId, themeStyle = "" }) {
  if (!ownerId) return;
  syncDataBoxDigestResend({ ownerId, active: true });
  controller ||= createDataBoxDigestResendController({ apiJson, onChange: paint });
  if (!host) {
    previousFocus = document.activeElement;
    host = document.createElement("div"); host.className = "ds-plus-page module-theme-scope";
    if (themeStyle) host.setAttribute("style", themeStyle);
    document.body.append(host);
    background = document.querySelector("#app"); previousInert = Boolean(background?.inert);
    if (background) background.inert = true;
    host.addEventListener("click", (event) => {
      event.stopPropagation();
      if (event.target.closest("[data-digest-resend-close]")) closeDialog();
      else if (event.target.closest("[data-digest-resend-refresh]")) void controller.refresh();
      else if (event.target.closest("[data-digest-resend-submit]")) void controller.submit();
    });
    host.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeDialog(); }
      if (event.key !== "Tab") return;
      const elements = [...host.querySelectorAll('button:not([disabled]):not([tabindex="-1"])')];
      const first = elements[0]; const last = elements.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement?.getAttribute("role") === "dialog")) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
  }
  paint(controller.getState());
  await controller.open();
}
