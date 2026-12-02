import { dataBoxDigestDateLabel, dataBoxDigestPeriodLabel } from "./data-box-digest-window.js";
import { dataBoxDigestForwardMailto } from "./data-box-digest-forward.js";

export const DATA_BOX_DIGEST_FROM_NAME = "Šarlota Kaiser";

const FONT = "'Quicksand',Arial,Helvetica,sans-serif";
const NAVY = "#17384a";
const PRIMARY = "#a3ca30";

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
}

function messageCount(count) {
  return `${count} ${count === 1 ? "zpráva" : count >= 2 && count <= 4 ? "zprávy" : "zpráv"}`;
}

function receivedAt(value) {
  return new Intl.DateTimeFormat("cs-CZ", {
    timeZone: "Europe/Prague", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit"
  }).format(new Date(value));
}

function httpsUrl(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new TypeError("Neplatná adresa přímého odkazu.");
  return value;
}

function mailboxColor(group) {
  const identity = `${group.id || ""} ${group.name || ""}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (identity.includes("nanolab")) return "#4d9dce";
  if (identity.includes("kaiser")) return "#78a958";
  // New mailboxes keep their colour even when other groups are added or reordered.
  const palette = ["#588e88", "#8575a9", "#ac824e", "#617f9b"];
  let hash = 0;
  for (const character of String(group.id || group.name || "")) hash = (hash * 31 + character.codePointAt(0)) >>> 0;
  return palette[hash % palette.length];
}

function buttonMarkup(url, label, primary = false) {
  const color = primary ? PRIMARY : NAVY;
  // Inline colour on both elements also survives clients that override link styles.
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;"><tr><td align="center" bgcolor="${color}" style="border-radius:7px;background:${color};">
    <a class="digest-action" href="${escapeHtml(url)}" style="font-family:${FONT};display:block;padding:12px 9px;border:1px solid ${color};border-radius:7px;background:${color};color:#ffffff!important;text-align:center;text-decoration:none;font-size:14px;line-height:20px;font-weight:700;mso-padding-alt:0;"><span style="color:#ffffff!important;">${escapeHtml(label)}</span></a>
  </td></tr></table>`;
}

function messageButton(url) {
  return buttonMarkup(httpsUrl(url), "Otevřít zprávu", true);
}

function attachmentLabel(file) {
  return `${file.mimeType === "application/pdf" ? "PDF · " : ""}${file.fileName}`;
}

function attachmentMarkup(file) {
  if (!file.available || !file.url) {
    return `<p style="margin:9px 0 0;font-size:12px;line-height:18px;color:#8a501b;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(file.fileName)} · příloha zatím není dostupná</p>`;
  }
  const url = httpsUrl(file.previewUrl || file.url);
  return `<p style="margin:9px 0 0;font-size:13px;line-height:20px;overflow-wrap:anywhere;word-break:break-word;"><a class="attachment-link" href="${escapeHtml(url)}" style="font-family:${FONT};color:${NAVY};text-decoration:underline;">${escapeHtml(attachmentLabel(file))}</a></p>`;
}

function forwardAction(message, mailboxName) {
  const forward = dataBoxDigestForwardMailto(message, { mailboxName });
  return forward.url ? buttonMarkup(forward.url, "Přeposlat")
    : '<p style="margin:0;font-size:12px;line-height:18px;color:#617381;">Pro přeposlání zkopírujte odkaz na zprávu do nového e-mailu.</p>';
}

function messageMarkup(message, mailboxName) {
  const attachments = message.link.attachments.map(attachmentMarkup).join("");
  return `<tr><td class="pad" style="padding:0 28px 16px;">
    <table class="message-card" role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="table-layout:fixed;border-collapse:separate;border:1px solid #dce4e9;border-radius:12px;background:#ffffff;box-shadow:0 3px 9px rgba(23,56,74,0.07);"><tr>
      <td class="message-main" valign="top" style="padding:21px 20px;overflow-wrap:anywhere;word-break:break-word;">
        <p style="margin:0;font-size:13px;line-height:21px;color:#536976;">Odesílatel: <strong style="color:${NAVY};font-weight:700;">${escapeHtml(message.sender_name || "Odesílatel neuveden")}</strong></p>
        <p class="message-subject" style="margin:8px 0 15px;font-size:18px;line-height:26px;font-weight:700;color:${NAVY};overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(message.subject || "Bez předmětu")}</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e1e7eb;"><tr><td style="padding-top:12px;">
          <p style="margin:0;font-size:12px;line-height:20px;color:#617381;">Přijato: ${escapeHtml(receivedAt(message.receipt_at))}</p>
          <p style="margin:3px 0 0;font-size:12px;line-height:20px;color:#617381;overflow-wrap:anywhere;word-break:break-word;">ID zprávy: ${escapeHtml(message.isds_message_id)}</p>
        </td></tr></table>
      </td>
      <td class="message-actions" width="174" valign="top" style="width:174px;padding:20px 20px 20px 0;">
        ${messageButton(message.link.url)}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td height="8" style="height:8px;font-size:0;line-height:0;">&nbsp;</td></tr></table>
        ${forwardAction(message, mailboxName)}
        ${attachments ? `<div class="attachment-list" style="padding-top:3px;text-align:right;">${attachments}</div>` : ""}
      </td>
    </tr></table>
  </td></tr>`;
}

function mailboxMarkup(group) {
  const color = mailboxColor(group);
  const count = group.verified ? messageCount(group.messages.length) : "neověřeno";
  const messages = group.messages.length ? group.messages.map((message) => messageMarkup(message, group.name)).join("")
    : `<tr><td class="pad" style="padding:0 28px 20px;"><p style="margin:0;padding:16px 18px;border:1px solid #e1e7eb;border-radius:10px;font-size:13px;line-height:21px;color:#617381;">${group.verified ? "Za uvedené období nebyly nalezeny nové zprávy." : "Aktuální počet přijatých zpráv nelze potvrdit."}</p></td></tr>`;
  return `<tr><td class="pad" style="padding:8px 28px 14px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;"><tr><td class="mailbox-band" bgcolor="${color}" style="padding:16px 18px;border-radius:10px;background:${color};color:#ffffff;">
      <h2 style="margin:0;font-family:${FONT};font-size:19px;line-height:27px;font-weight:700;color:#ffffff;overflow-wrap:anywhere;word-break:break-word;">Schránka: ${escapeHtml(group.name)} <span style="white-space:nowrap;">(${escapeHtml(count)})</span></h2>
    </td></tr></table>
  </td></tr>${messages}`;
}

/** Live HTML version of the user-selected OpenArt design; no screenshot content. */
export function renderDataBoxDigestEmail({ window, groups, warnings = [], fromEmail, linkTtlDays }) {
  const total = groups.reduce((sum, group) => sum + group.messages.length, 0);
  const incomplete = warnings.length > 0;
  const period = dataBoxDigestPeriodLabel(window);
  const runDate = dataBoxDigestDateLabel(window.runDate);
  const subject = `Datové schránky · ${period}${incomplete ? " · neúplný přehled" : ""}`;
  const headline = total ? `${messageCount(total)} ${incomplete ? "v uložených datech" : "v přehledu"}` : incomplete ? "Úplnost přehledu se nepodařilo ověřit" : "Žádné nové datové zprávy";
  const warningMarkup = incomplete ? `<tr><td class="pad" style="padding:0 28px 18px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#fff5e8" style="border-collapse:separate;border:1px solid #f0dfc8;border-radius:10px;"><tr><td style="padding:17px 18px;">
    <p style="margin:0 0 8px;font-size:15px;line-height:22px;font-weight:700;color:#7a4918;">Přehled není úplný</p><p style="margin:0;font-size:13px;line-height:21px;color:#7a4918;">${warnings.map(escapeHtml).join("<br>")}<br>Níže jsou dostupné uložené zprávy. Chybějící ověření neznamená nulový počet přijatých zpráv.</p>
  </td></tr></table></td></tr>` : "";
  const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><link href="https://fonts.googleapis.com/css2?family=Quicksand:wght@400;500;600;700&amp;display=swap" rel="stylesheet"><title>${escapeHtml(subject)}</title>
    <style>body{margin:0;padding:0;background:#eef5f7}body,table,td,p,a,span,h1,h2{font-family:${FONT}}table{border-collapse:collapse}a{color:${NAVY}}@media screen and (max-width:600px){.outer{padding:10px 8px 22px!important}.brand{padding:18px 8px 22px!important;font-size:24px!important}.pad{padding-left:16px!important;padding-right:16px!important}.digest-header{padding-top:25px!important}.headline{font-size:27px!important;line-height:35px!important}.run-date{font-size:19px!important;line-height:27px!important}.message-main,.message-actions{display:block!important;width:auto!important;box-sizing:border-box!important}.message-main{padding:18px!important}.message-actions{padding:0 18px 18px!important}.attachment-list{text-align:left!important}.mailbox-band{padding:14px 15px!important}.mailbox-band h2{font-size:17px!important;line-height:25px!important}.message-subject{font-size:17px!important;line-height:25px!important}}</style>
    </head><body style="margin:0;padding:0;background:#eef5f7;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(headline)}. ${escapeHtml(period)}.</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef5f7" style="background:#eef5f7;background-image:linear-gradient(125deg,#e4f2fb 0%,#eff6e8 55%,#f4f6f9 100%);font-family:${FONT};color:${NAVY};"><tr><td class="outer" align="center" style="padding:20px 16px 32px;">
    <!--[if mso]><table role="presentation" width="740" cellpadding="0" cellspacing="0" align="center"><tr><td><![endif]-->
    <table class="digest-shell" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:740px;border-collapse:separate;">
      <tr><td class="brand" align="center" style="padding:20px 12px 30px;font-family:${FONT};font-size:29px;line-height:38px;letter-spacing:0.3px;font-weight:700;color:${NAVY};">SMART-ODPADY</td></tr>
      <tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid #dce4e9;border-radius:18px;box-shadow:0 7px 24px rgba(23,56,74,0.09);">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr><td class="pad digest-header" align="center" style="padding:31px 28px 23px;">
            <h1 class="headline" style="margin:0;font-size:31px;line-height:40px;font-weight:700;color:${NAVY};">Přijaté datové zprávy</h1>
            <p class="run-date" style="margin:15px 0 0;font-size:22px;line-height:30px;color:${NAVY};">${escapeHtml(runDate)}</p>
            <p style="margin:9px 0 0;font-size:14px;line-height:22px;color:#536976;">Období: ${escapeHtml(period)}</p>
            <p style="margin:10px 0 0;font-size:12px;line-height:20px;color:#617381;">Odesílatel: <strong>${DATA_BOX_DIGEST_FROM_NAME}</strong> · ${escapeHtml(fromEmail)}</p>
            <p style="margin:15px 0 0;font-size:13px;line-height:21px;font-weight:700;color:#536976;">${escapeHtml(headline)} <span style="font-weight:400;">· počet schránek: ${groups.length}</span></p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding-top:21px;border-bottom:1px solid #dce4e9;font-size:0;line-height:0;">&nbsp;</td></tr></table>
          </td></tr>
          ${warningMarkup}
          ${groups.map(mailboxMarkup).join("")}
          <tr><td class="pad" style="padding:9px 28px 28px;"><p style="margin:0;font-size:12px;line-height:20px;color:#617381;">Zprávu i každou dostupnou přílohu otevřete bez přihlášení do Smart-odpadů. Přímé odkazy platí ${escapeHtml(linkTtlDays)} dní od vytvoření a umožňují přístup každému, kdo má tento e-mail.</p></td></tr>
        </table>
      </td></tr>
      <tr><td class="pad" align="center" style="padding:22px 28px 0;"><p style="margin:0;font-size:12px;line-height:20px;color:#677b87;">Smart-odpady · Po–Pá v 09:00 (Europe/Prague).<br>Přehled za předchozí kalendářní den, v pondělí za pátek až neděli.</p></td></tr>
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
    </td></tr></table></body></html>`;
  const text = ["SMART-ODPADY · Přijaté datové zprávy", `Datum přehledu: ${runDate}`, `Období: ${period}`, headline, ...warnings.map((warning) => `NEÚPLNÝ PŘEHLED: ${warning}`), "", ...groups.flatMap((group) => [group.name, ...(group.messages.length ? group.messages.flatMap((message) => [
    `${message.sender_name || "Odesílatel neuveden"} · ${receivedAt(message.receipt_at)}`,
    message.subject || "Bez předmětu", `ID zprávy: ${message.isds_message_id}`, `Otevřít zprávu: ${message.link.url}`,
    ...message.link.attachments.map((file) => `${file.fileName}: ${file.available && file.url ? file.previewUrl || file.url : "příloha zatím není dostupná"}`),
    (() => { const forward = dataBoxDigestForwardMailto(message, { mailboxName: group.name }); return forward.url ? `Přeposlat: ${forward.url}` : "Pro přeposlání zkopírujte odkaz na zprávu do nového e-mailu."; })(), ""
  ]) : [group.verified ? "Žádné nové zprávy za uvedené období." : "Aktuální počet přijatých zpráv nelze potvrdit.", ""])]), DATA_BOX_DIGEST_FROM_NAME, fromEmail, "Po–Pá v 09:00 Europe/Prague; v pondělí za pátek až neděli.", `Odkazy platí ${linkTtlDays} dní; umožňují přístup každému držiteli e-mailu.`].join("\n");
  return { subject, html, text, messageCount: total, incomplete };
}
