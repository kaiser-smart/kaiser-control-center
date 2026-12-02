// A conservative application budget, not a universal mail-client guarantee.
export const MAILTO_MAX_LENGTH = 2000;

function safeText(value) {
  return Array.from(String(value ?? ""), (character) => {
    const point = character.codePointAt(0);
    return point >= 0xd800 && point <= 0xdfff ? "\ufffd" : character;
  }).join("").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
}

function httpsLink(value) {
  const url = String(value ?? "");
  if (!url || /[\u0000-\u0020\u007f]/.test(url)) return null;
  if (Array.from(url).some((character) => {
    const point = character.codePointAt(0);
    return point >= 0xd800 && point <= 0xdfff;
  })) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? {url, parsed} : null;
  } catch { return null; }
}

function attachmentLink(file, messageLink) {
  if (!file.available || !file.url) return null;
  const link = httpsLink(file.previewUrl || file.url);
  const prefix = `${messageLink.parsed.pathname.replace(/\/$/, "")}/prilohy/`;
  if (!link || link.parsed.origin !== messageLink.parsed.origin || !link.parsed.pathname.startsWith(prefix)) return null;
  const suffix = link.parsed.pathname.slice(prefix.length);
  return suffix && !suffix.includes("/") ? link.url : null;
}

function mailto(subject, lines) {
  // RFC 6068: only subject/body, UTF-8 percent encoding, CRLF in the body.
  // The recipient is intentionally empty; the user reviews and sends it.
  return `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(lines.join("\r\n"))}`;
}

function shortened(value, count) {
  const points = Array.from(value);
  return points.length > count ? `${points.slice(0, count - 1).join("")}…` : value;
}

/** Prepare only the selected message; reuse its existing scoped links. */
export function dataBoxDigestForwardMailto(message, {mailboxName = ""} = {}) {
  const link = httpsLink(message?.link?.url);
  if (!link || !/^\/datove-schranky-plus\/prehled\/[^/]+\/?$/.test(link.parsed.pathname)) return {url:null, compact:false};
  const title = safeText(message.subject) || "Bez předmětu";
  const id = safeText(message.isds_message_id);
  const mailbox = safeText(mailboxName);
  const sender = safeText(message.sender_name) || "Odesílatel neuveden";
  const attachments = Array.isArray(message.link.attachments) ? message.link.attachments : [];
  const subject = `Přeposlaná datová zpráva: ${title}`;
  const details = [
    "Dobrý den,", "", "posílám vybranou datovou zprávu.", "",
    ...(mailbox ? [`Schránka: ${mailbox}`] : []),
    `Odesílatel: ${sender}`, `Předmět: ${title}`, `ID zprávy: ${id}`, "",
    "Otevřít zprávu bez přihlášení:", link.url
  ];
  const attachmentLines = attachments.flatMap((file) => {
    const url = attachmentLink(file, link);
    return [`${safeText(file.fileName) || "Příloha"}${url ? "" : " · příloha zatím není dostupná"}`, ...(url ? [url] : [])];
  });
  const body = [...details, ...(attachments.length ? ["", "Přílohy:", ...attachmentLines] : []), "", "Platnost odkazů zůstává stejná jako v původním přehledu."];
  const full = mailto(subject, body);
  if (full.length <= MAILTO_MAX_LENGTH) return {url:full, compact:false};

  // Large attachment lists stay available through the same message page.
  // Never cut or rebuild a bearer URL, and never silently omit its files.
  const compactSubject = `Přeposlaná datová zpráva: ${shortened(title, 120)}`;
  const compactBody = [
    "Dobrý den,", "", "posílám vybranou datovou zprávu.", "",
    `Předmět: ${shortened(title, 120)}`, `ID zprávy: ${shortened(id, 80)}`, "",
    "Zprávu a všechny její přílohy otevřete bez přihlášení z tohoto odkazu:", link.url,
    "", "Platnost odkazů zůstává stejná jako v původním přehledu."
  ];
  const compact = mailto(compactSubject, compactBody);
  if (compact.length <= MAILTO_MAX_LENGTH) return {url:compact, compact:true};
  const minimal = mailto("Přeposlaná datová zpráva", [
    "Vybraná datová zpráva a její přílohy bez přihlášení:", link.url,
    "", "Platnost odkazu se nemění."
  ]);
  return {url:minimal.length <= MAILTO_MAX_LENGTH ? minimal : null, compact:true};
}
