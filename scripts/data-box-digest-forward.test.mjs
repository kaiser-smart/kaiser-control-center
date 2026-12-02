import assert from "node:assert/strict";
import { after, test } from "node:test";
import { dataBoxDigestForwardMailto, MAILTO_MAX_LENGTH } from "../functions/_lib/data-box-digest-forward.js";
import { renderDataBoxDigestEmail } from "../functions/_lib/data-box-digest-email.js";
import { dataBoxDigestWindow } from "../functions/_lib/data-box-digest-window.js";

const originalFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error("Forward compose tests must never contact a service or send email"); };
after(() => { globalThis.fetch = originalFetch; });

function messageFixture(letter = "A", overrides = {}) {
  const url = `https://smart.invalid/datove-schranky-plus/prehled/${letter.repeat(43)}`;
  return {
    id: `message-${letter}`,
    isds_message_id: `ISDS-${letter}`,
    sender_name: `Úřad ${letter}`,
    subject: `Výzva ${letter} k doplnění údajů`,
    receipt_at: "2026-12-01T10:00:00Z",
    link: {
      messageId: `message-${letter}`,
      url,
      expiresAt: "2027-01-01T08:00:00Z",
      attachments: [{
        id: `attachment-${letter}`, fileName: `Příloha ${letter}.pdf`, mimeType: "application/pdf", available: true,
        url: `${url}/prilohy/attachment-${letter}`,
        previewUrl: `${url}/prilohy/attachment-${letter}?preview=1`
      }]
    },
    ...overrides
  };
}

function composeFields(url) {
  assert.equal(typeof url, "string");
  assert.ok(url.startsWith("mailto:?"), "The recipient is chosen in the user's email application");
  assert.doesNotMatch(url, /[^\x21-\x7e]/, "The URI contains encoded UTF-8 rather than raw spaces or controls");
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "mailto:");
  assert.equal(parsed.pathname, "");
  assert.equal(parsed.hash, "");
  assert.deepEqual([...parsed.searchParams.keys()].sort(), ["body", "subject"], "No to/cc/bcc or other headers are supplied");
  return { subject: parsed.searchParams.get("subject"), body: parsed.searchParams.get("body") };
}

function decodeHtmlAttribute(value) {
  return value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

function render(groups) {
  return renderDataBoxDigestEmail({
    window: dataBoxDigestWindow("2026-12-02T08:00:00Z"),
    groups, warnings: [], fromEmail: "fixture-sender@example.invalid", linkTtlDays: 30
  });
}

test("forward opens an unaddressed draft with exactly the selected message and its available links", () => {
  const message = messageFixture();
  const before = structuredClone(message);
  const draft = dataBoxDigestForwardMailto(message, { mailboxName: "Schránka A" });
  assert.equal(draft.compact, false);
  const { subject, body } = composeFields(draft.url);
  assert.ok(subject.includes(message.subject));
  for (const value of ["Schránka A", message.sender_name, message.isds_message_id, message.link.url, message.link.attachments[0].fileName, message.link.attachments[0].previewUrl]) {
    assert.ok(body.includes(value), `Forward body preserves selected metadata or URL: ${value}`);
  }
  assert.ok(draft.url.length <= MAILTO_MAX_LENGTH);
  assert.deepEqual(message, before, "Preparing a compose link does not change message state");
});

test("each rendered forward action stays inside its message across multiple mailboxes", () => {
  const messages = [messageFixture("A"), messageFixture("B"), messageFixture("C")];
  const email = render([
    { name: "Schránka první", verified: true, messages: messages.slice(0, 2) },
    { name: "Schránka druhá", verified: true, messages: messages.slice(2) }
  ]);
  const forwards = [...email.html.matchAll(/<a\b[^>]*href="(mailto:[^"]+)"[^>]*>[\s\S]*?<\/a>/g)];
  assert.equal(forwards.length, messages.length);
  for (const [index, match] of forwards.entries()) {
    const { subject, body } = composeFields(decodeHtmlAttribute(match[1]));
    assert.ok(subject.includes(messages[index].subject));
    assert.ok(body.includes(messages[index].link.url));
    assert.ok(body.includes(messages[index].link.attachments[0].previewUrl));
    assert.ok(body.includes(index < 2 ? "Schránka první" : "Schránka druhá"));
    for (const [otherIndex, other] of messages.entries()) {
      if (otherIndex === index) continue;
      assert.ok(!body.includes(other.link.url), "Another message's bearer URL must not enter this draft");
      assert.ok(!body.includes(other.isds_message_id));
      assert.ok(!subject.includes(other.subject));
    }
    assert.match(match[0], /Přeposlat/);
    assert.match(match[0], /background:\s*#17384a/i);
    assert.match(match[0], /color:\s*#ffffff/i);
    assert.match(match[0], /Quicksand/);
  }
});

test("selected design keeps real dates, every mailbox and stable company colours without screenshot content", () => {
  const groups = [
    { id: "dbp-kaiser-servis", name: "Kaiser servis", verified: true, messages: [messageFixture("A")] },
    { id: "dbp-nanolab-fixture", name: "Nanolab", verified: true, messages: [messageFixture("B")] },
    { id: "dbp-future", name: "Budoucí <schránka>", verified: true, messages: [] }
  ];
  const options = { window: dataBoxDigestWindow("2026-07-07T07:00:00Z"), groups, fromEmail: "fixture-sender@example.invalid", linkTtlDays: 60 };
  const email = renderDataBoxDigestEmail(options);
  assert.equal(email.messageCount, 2);
  assert.ok(email.html.includes("7. července 2026"));
  assert.ok(email.html.includes("fixture-sender@example.invalid"));
  assert.ok(email.html.includes("počet schránek: 3"));
  assert.ok(email.html.includes("Budoucí &lt;schránka&gt;"));
  assert.ok(email.html.includes("Za uvedené období nebyly nalezeny nové zprávy."));
  assert.ok(email.html.includes("60 dní"));
  assert.ok(email.html.includes("09:00 (Europe/Prague)"));
  assert.doesNotMatch(email.html, /<img\b|\bSEČ\b|2\. prosince 2026/i);
  assert.ok(email.text.includes("Budoucí <schránka>"));
  assert.ok(email.text.includes("Žádné nové zprávy za uvedené období."));
  const bands = (html) => new Map([...html.matchAll(/class="mailbox-band" bgcolor="([^"]+)"[\s\S]*?<h2[^>]*>Schránka: ([\s\S]*?) <span/g)].map((match) => [match[2], match[1]]));
  const colours = bands(email.html);
  assert.notEqual(colours.get("Kaiser servis"), colours.get("Nanolab"));
  assert.deepEqual(bands(renderDataBoxDigestEmail({ ...options, groups: [...groups].reverse() }).html), colours);
});

test("the live email still rejects unsafe message and attachment links", () => {
  const unsafeMessage = messageFixture();
  unsafeMessage.link.url = "javascript:alert(1)";
  assert.throws(() => render([{ name: "Fixture", verified: true, messages: [unsafeMessage] }]), TypeError);
  const unsafeAttachment = messageFixture();
  unsafeAttachment.link.attachments[0].url = "http://unsafe.invalid/private";
  unsafeAttachment.link.attachments[0].previewUrl = "javascript:alert(1)";
  assert.throws(() => render([{ name: "Fixture", verified: true, messages: [unsafeAttachment] }]), TypeError);
});

test("Unicode and mailto delimiters round-trip without creating HTML or recipient headers", () => {
  const message = messageFixture("A", {
    subject: 'Žádost & zápočet? 50% + #číslo "A" <b>ď</b>',
    sender_name: '<img src=x onerror=alert(1)> Úřad & synové'
  });
  message.link.attachments[0].fileName = 'Příloha & doplnění 50% + "A" <script>.pdf';
  const draft = dataBoxDigestForwardMailto(message, { mailboxName: "Česká schránka & spol." });
  const { subject, body } = composeFields(draft.url);
  assert.ok(subject.includes(message.subject));
  assert.ok(body.includes(message.sender_name));
  assert.ok(body.includes(message.link.attachments[0].fileName));
  assert.ok(body.includes(message.link.attachments[0].previewUrl));
  const email = render([{ name: "Česká schránka", verified: true, messages: [message] }]);
  assert.doesNotMatch(email.html, /<img\b|<script\b|<b>ď<\/b>/i);
  assert.match(email.html, /&lt;img/);
  assert.match(email.html, /&lt;script&gt;/);
});

test("header controls and query-shaped metadata cannot prefill additional recipients", () => {
  const message = messageFixture("A", {
    subject: "Výzva\r\nBcc: other@example.invalid\u0000\t &bcc=third@example.invalid&subject=override",
    sender_name: "Úřad\u0001\u007f\r\nX-Test: fixture"
  });
  const { subject, body } = composeFields(dataBoxDigestForwardMailto(message).url);
  assert.doesNotMatch(subject, /[\u0000-\u001f\u007f]/, "A subject is one header line");
  assert.doesNotMatch(body, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
  assert.ok(body.includes(message.link.url));
});

test("a malformed UTF-16 metadata value cannot abort composition of the daily digest", () => {
  const message = messageFixture("A", { subject: "Poškozené \ud800 a \udfff · český text", sender_name: "Úřad \ud800" });
  message.link.attachments[0].fileName = "Příloha \udfff.pdf";
  let draft;
  assert.doesNotThrow(() => { draft = dataBoxDigestForwardMailto(message, { mailboxName: "Schránka \ud800" }); });
  const { subject, body } = composeFields(draft.url);
  assert.ok(subject.includes("český text"));
  assert.ok(body.includes(message.link.url));
  assert.doesNotThrow(() => render([{ name: "Schránka", verified: true, messages: [message] }]));
});

test("missing main links cannot produce a forward action; unavailable or unrelated attachments cannot leak", () => {
  const original = messageFixture();
  for (const url of [undefined, "", "javascript:alert(1)", "mailto:other@example.invalid", "http://smart.invalid/message", "https://user:password@smart.invalid/message", "https://smart.invalid/unrelated-page"]) {
    const message = { ...original, link: { ...original.link, url } };
    assert.equal(dataBoxDigestForwardMailto(message).url, null);
  }
  assert.equal(dataBoxDigestForwardMailto({ ...original, link: undefined }).url, null);
  const other = messageFixture("B");
  original.link.attachments.push(
    { id: "missing", fileName: "Chybějící.pdf", mimeType: "application/pdf", available: false, url: `${original.link.url}/prilohy/missing` },
    { id: "empty", fileName: "Bez odkazu.pdf", available: true, url: null },
    { ...other.link.attachments[0], fileName: "Jiná zpráva.pdf" },
    { id: "external", fileName: "Jiný server.pdf", available: true, url: "https://unrelated.invalid/private" },
    { id: "script", fileName: "Aktivní odkaz.pdf", available: true, url: "javascript:alert(1)" }
  );
  const { body } = composeFields(dataBoxDigestForwardMailto(original).url);
  assert.ok(body.includes(original.link.attachments[0].previewUrl));
  assert.ok(!body.includes("/prilohy/missing"));
  assert.ok(!body.includes(other.link.url));
  assert.ok(!body.includes("https://unrelated.invalid"));
  assert.ok(!body.includes("javascript:"));
  assert.ok(!body.includes("undefined") && !body.includes(": null"));
});

test("long Unicode metadata and many attachments use a bounded, explicit message-detail fallback", () => {
  const message = messageFixture("A", { subject: "Žádost 📨 ".repeat(900), sender_name: "Odesílatel ".repeat(300) });
  message.link.attachments = Array.from({ length: 60 }, (_, index) => ({
    id: `file-${index}`, fileName: `Příloha ${index} ${"dlouhý název 📨 ".repeat(30)}.pdf`, mimeType: "application/pdf", available: true,
    url: `${message.link.url}/prilohy/file-${index}`, previewUrl: `${message.link.url}/prilohy/file-${index}?preview=1`
  }));
  const draft = dataBoxDigestForwardMailto(message, { mailboxName: "Schránka ".repeat(400) });
  assert.equal(MAILTO_MAX_LENGTH, 2000, "The application uses a deliberate compose-link budget");
  assert.equal(draft.compact, true);
  assert.ok(draft.url.length <= MAILTO_MAX_LENGTH);
  const { body } = composeFields(draft.url);
  assert.ok(body.includes(message.link.url), "The complete bearer URL must survive without token truncation");
  assert.match(body, /příloh/iu, "The compact draft tells the user where to find attachments");
  assert.ok(!body.includes("/prilohy/"), "The compact form links the complete scoped message page instead of a partial attachment list");
  assert.ok(!body.includes("null") && !body.includes("undefined"));
});

test("an irreducibly over-budget message URL is omitted rather than truncated", () => {
  const message = messageFixture();
  message.link.url = `https://smart.invalid/datove-schranky-plus/prehled/${"x".repeat(MAILTO_MAX_LENGTH + 1)}`;
  const draft = dataBoxDigestForwardMailto(message);
  assert.equal(draft.url, null);
  assert.equal(draft.compact, true);
});
