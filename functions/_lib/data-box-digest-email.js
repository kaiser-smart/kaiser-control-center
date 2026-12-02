import { dataBoxDigestDateLabel, dataBoxDigestPeriodLabel } from "./data-box-digest-window.js";
import { dataBoxDigestForwardMailto } from "./data-box-digest-forward.js";

export const DATA_BOX_DIGEST_FROM_NAME = "Šarlota Kaiser";

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
}

function messageCount(count) {
  return `${count} ${count === 1 ? "zpráva" : count >= 2 && count <= 4 ? "zprávy" : "zpráv"}`;
}

function receivedAt(value) {
  return new Intl.DateTimeFormat("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function buttonMarkup(url, label, primary = false, external = true) {
  // Inline colour on both the anchor and text survives common mail clients.
  return `<a href="${escapeHtml(url)}" style="font-family:'Quicksand',Arial,Helvetica,sans-serif;display:inline-block;margin:0 6px 6px 0;padding:12px ${primary ? 14 : 11}px;background:${primary ? "#a3ca30" : "#252a25"};border-radius:4px;color:#ffffff!important;text-decoration:none;${primary ? "font-weight:bold;" : ""}"><span style="color:#ffffff!important;">${escapeHtml(label)}${external ? "&nbsp;↗" : ""}</span></a>`;
}

function button(url, label, primary = false) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new TypeError("Neplatná adresa přímého odkazu.");
  return buttonMarkup(url, label, primary);
}

function attachmentLabel(file) {
  return `${file.mimeType === "application/pdf" ? "PDF · " : ""}${file.fileName}`;
}

function forwardAction(message, mailboxName) {
  const forward = dataBoxDigestForwardMailto(message, {mailboxName});
  return forward.url ? buttonMarkup(forward.url, "Přeposlat", true, false)
    : '<span style="display:block;font-size:12px;line-height:20px;color:#626a60;">Pro přeposlání zkopírujte odkaz na zprávu do nového e-mailu.</span>';
}

function messageMarkup(message, mailboxName) {
  const attachmentButtons = message.link.attachments.map((file) => file.available && file.url
    ? button(file.previewUrl || file.url, attachmentLabel(file))
    : `<span style="display:block;font-size:12px;line-height:20px;color:#8a501b;">${escapeHtml(file.fileName)} · příloha zatím není dostupná</span>`).join("");
  return `<tr><td class="pad" style="padding:20px 38px 23px;border-bottom:1px solid #e6e9e1;">
    <table role="presentation" width="100%"><tr><td class="sender" style="font-size:13px;line-height:20px;font-weight:bold;color:#505a4a;">${escapeHtml(message.sender_name || "Odesílatel neuveden")}</td><td class="time" align="right" style="font-size:12px;line-height:20px;color:#727a6b;width:140px;">${escapeHtml(receivedAt(message.receipt_at))}</td></tr></table>
    <p style="margin:7px 0 0;font-size:17px;line-height:25px;font-weight:bold;color:#263217;overflow-wrap:anywhere;">${escapeHtml(message.subject || "Bez předmětu")}</p>
    <p style="margin:8px 0 0;font-size:12px;line-height:18px;color:#757e6d;">ID zprávy: ${escapeHtml(message.isds_message_id)}</p>
    <p style="margin:12px 0 0;font-size:13px;line-height:20px;">${button(message.link.url, "Otevřít zprávu", true)}${forwardAction(message, mailboxName)}${attachmentButtons}</p>
  </td></tr>`;
}

/** Module-specific email design approved in the DS digest conversation. */
export function renderDataBoxDigestEmail({ window, groups, warnings = [], fromEmail, linkTtlDays }) {
  const total = groups.reduce((sum, group) => sum + group.messages.length, 0);
  const incomplete = warnings.length > 0;
  const period = dataBoxDigestPeriodLabel(window);
  const subject = `Datové schránky · ${period}${incomplete ? " · neúplný přehled" : ""}`;
  const headline = total ? `${messageCount(total)} ${incomplete ? "v uložených datech" : "v přehledu"}` : incomplete ? "Úplnost přehledu se nepodařilo ověřit" : "Žádné nové datové zprávy";
  const warningMarkup = incomplete ? `<tr><td class="pad" style="padding:20px 38px;background:#fff5e8;border-bottom:1px solid #f0dfc8;"><p style="margin:0 0 8px;font-size:15px;line-height:22px;font-weight:bold;color:#7a4918;">Přehled není úplný</p><p style="margin:0;font-size:13px;line-height:21px;color:#7a4918;">${warnings.map(escapeHtml).join("<br>")}<br>Níže jsou dostupné uložené zprávy. Chybějící ověření neznamená nulový počet přijatých zpráv.</p></td></tr>` : "";
  const contents = groups.map((group) => `<tr><td class="pad" style="padding:28px 38px 0;"><h2 style="margin:0;font-size:18px;line-height:25px;font-weight:bold;">${escapeHtml(group.name)} <span style="font-size:13px;font-weight:normal;color:#747d70;">· ${group.verified ? messageCount(group.messages.length) : "neověřeno"}</span></h2><div style="margin-top:11px;height:2px;background:#a3ca30;font-size:0;line-height:0;">&nbsp;</div></td></tr>${group.messages.map((message) => messageMarkup(message, group.name)).join("")}${group.messages.length ? "" : `<tr><td class="pad" style="padding:14px 38px 12px;font-size:13px;line-height:21px;color:#626a60;">${group.verified ? "Za uvedené období nebyly nalezeny nové zprávy." : "Aktuální počet přijatých zpráv nelze potvrdit."}</td></tr>`}`).join("");
  const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><link href="https://fonts.googleapis.com/css2?family=Quicksand:wght@400;500;600;700&amp;display=swap" rel="stylesheet"><title>${escapeHtml(subject)}</title><style>body{margin:0;padding:0;background:#f0f2ed}body,table,td,p,a,span,h1,h2{font-family:'Quicksand',Arial,Helvetica,sans-serif}table{border-collapse:collapse}a{color:#263217}@media screen and (max-width:600px){.outer{padding:16px 8px!important}.pad{padding-left:22px!important;padding-right:22px!important}.headline{font-size:27px!important;line-height:34px!important}.time{display:block!important;padding-top:5px!important;text-align:left!important;width:auto!important}.sender{display:block!important;width:auto!important}}</style></head><body>
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(headline)}. ${escapeHtml(period)}.</div>
    <table role="presentation" width="100%" style="background:#f0f2ed;font-family:'Quicksand',Arial,Helvetica,sans-serif;color:#252a25;"><tr><td class="outer" align="center" style="padding:28px 20px;"><table role="presentation" width="100%" style="max-width:680px;"><tr><td style="background:#ffffff;border:1px solid #dfe4da;"><table role="presentation" width="100%">
    <tr><td style="height:5px;background:#a3ca30;font-size:0;line-height:0;">&nbsp;</td></tr>
    <tr><td class="pad" style="padding:31px 38px 27px;background:#252a25;color:#ffffff;"><p style="margin:0 0 25px;font-size:15px;line-height:20px;letter-spacing:1px;font-weight:bold;">SMART<span style="color:#a3ca30;">-</span>ODPADY</p><p style="margin:0 0 9px;font-size:12px;line-height:18px;letter-spacing:1.2px;color:#c5ccbf;">DENNÍ PŘEHLED · ${escapeHtml(dataBoxDigestDateLabel(window.runDate).toLocaleUpperCase("cs-CZ"))}</p><h1 class="headline" style="margin:0;font-size:32px;line-height:39px;font-weight:bold;letter-spacing:-0.6px;">Přijaté datové zprávy</h1><p style="margin:14px 0 0;font-size:14px;line-height:22px;color:#d4d9d0;">Za ${escapeHtml(period)} · celé kalendářní dny</p></td></tr>
    <tr><td class="pad" style="padding:22px 38px;background:#f3f7e9;border-bottom:1px solid #e1e7d6;"><p style="margin:0;font-size:18px;line-height:26px;font-weight:bold;">${escapeHtml(headline)} <span style="font-size:14px;font-weight:normal;color:#59634d;">· počet schránek: ${groups.length}</span></p></td></tr>
    ${warningMarkup}<tr><td class="pad" style="padding:29px 38px 0;"><p style="margin:0;font-size:14px;line-height:23px;color:#626a60;">Dobrý den, posílám přehled přijatých datových zpráv. Zprávu i každou dostupnou přílohu otevřete přímo z e-mailu, bez přihlášení do Smart-odpadů.</p></td></tr>${contents}
    <tr><td class="pad" style="padding:28px 38px 32px;"><p style="margin:0;font-size:14px;line-height:23px;font-weight:bold;color:#343c2e;">${DATA_BOX_DIGEST_FROM_NAME}</p><p style="margin:2px 0 0;font-size:13px;line-height:21px;color:#737b6b;">${escapeHtml(fromEmail)}</p></td></tr>
    <tr><td class="pad" style="padding:20px 38px;background:#f7f8f5;border-top:1px solid #e6e9e1;"><p style="margin:0;font-size:12px;line-height:19px;color:#737b6b;">Smart-odpady · Po–Pá v 09.00 · Přehled za předchozí kalendářní den.<br>V pondělí za pátek až neděli. Časy jsou uvedeny v českém časovém pásmu.<br>Přímé odkazy platí ${linkTtlDays} dní od vytvoření. Umožňují přístup každému, kdo má tento e-mail.</p></td></tr>
    </table></td></tr></table></td></tr></table></body></html>`;
  const text = ["SMART-ODPADY · Přijaté datové zprávy", `Období: ${period}`, headline, ...warnings.map((warning) => `NEÚPLNÝ PŘEHLED: ${warning}`), "", ...groups.flatMap((group) => [group.name, ...(group.messages.length ? group.messages.flatMap((message) => [
    `${message.sender_name || "Odesílatel neuveden"} · ${receivedAt(message.receipt_at)}`,
    message.subject || "Bez předmětu", `ID zprávy: ${message.isds_message_id}`, `Otevřít zprávu: ${message.link.url}`,
    ...message.link.attachments.map((file) => `${file.fileName}: ${file.available && file.url ? file.previewUrl || file.url : "příloha zatím není dostupná"}`),
    (() => { const forward = dataBoxDigestForwardMailto(message, {mailboxName:group.name}); return forward.url ? `Přeposlat: ${forward.url}` : "Pro přeposlání zkopírujte odkaz na zprávu do nového e-mailu."; })(), ""
  ]) : [group.verified ? "Žádné nové zprávy za uvedené období." : "Aktuální počet přijatých zpráv nelze potvrdit.", ""])]), DATA_BOX_DIGEST_FROM_NAME, fromEmail, "Po–Pá v 09.00 Europe/Prague; v pondělí za pátek až neděli.", `Odkazy platí ${linkTtlDays} dní; umožňují přístup každému držiteli e-mailu.`].join("\n");
  return { subject, html, text, messageCount: total, incomplete };
}
