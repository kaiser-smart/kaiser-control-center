// One interpretation of Vistos finance fields for preview, publication and reconciliation.
// The preserved source payload wins over older normalized values, including old zero defaults.
export const VISTOS_INVOICE_FINANCE_CONTRACT = "vistos_invoice_issued_v3";

const ISO_CURRENCIES = new Set(("AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW CLF CLP CNY COP COU CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD USN UYI UYU UYW UZS VED VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWG ZWL").split(" "));
const RAW_AMOUNT_FIELDS = {
  totalAmount: ["PriceWithTax", "TotalAmount", "TotalPrice", "AmountTotal", "PriceTotal"],
  paidAmount: ["AmountPaid", "PaidAmount"],
  openAmount: ["RemainToPay", "OpenAmount", "RemainingAmount", "AmountOpen"]
};
const NORMALIZED_AMOUNT_FIELDS = {
  totalAmount: ["totalAmount", "total_amount", "priceWithTax", ...RAW_AMOUNT_FIELDS.totalAmount],
  paidAmount: ["paidAmount", "paid_amount", ...RAW_AMOUNT_FIELDS.paidAmount],
  openAmount: ["openAmount", "open_amount", "remainingAmount", ...RAW_AMOUNT_FIELDS.openAmount]
};

const clean = (value) => String(value ?? "").trim();
const record = (value) => value && typeof value === "object" && !Array.isArray(value);
const normalizedText = (value) => clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[\s-]+/g, "_");
const sourceOf = (invoice) => record(invoice.raw) ? { value: invoice.raw, raw: true } : { value: invoice, raw: false };

export function nullableInvoiceAmount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined || typeof value === "boolean" || (typeof value !== "number" && typeof value !== "string")) return null;
  const text = clean(value).replace(/[\s\u00a0\u202f]+/g, "").replace(",", ".");
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
  const amount = Number(text);
  return Number.isFinite(amount) ? amount : null;
}

function optionalBoolean(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const text = clean(value).toLowerCase();
  if (["true", "1", "ano", "yes", "paid", "uhrazeno"].includes(text)) return true;
  if (["false", "0", "ne", "no", "unpaid", "neuhrazeno"].includes(text)) return false;
  return null;
}

function fieldEvidence(source, names, parser) {
  const field = names.find((name) => Object.hasOwn(source.value, name));
  const original = field ? source.value[field] : undefined;
  const value = field ? parser(original) : null;
  const state = !field ? "missing" : original === null ? "null" : original === undefined || clean(original) === "" ? "empty" : value === null ? "invalid" : "known";
  return { field: field || null, source: source.raw ? "raw" : "normalized", state, value };
}

function referenceParts(value, field) {
  const nested = record(value[field]) ? value[field] : {};
  const first = (names) => names.map((name) => value[name]).find((item) => item !== null && item !== undefined && clean(item) !== "");
  const id = first([`${field}_RecordId`, `${field}.RecordId`, `${field}_Id`, `${field}.Id`])
    ?? nested.RecordId ?? nested.Id ?? nested.Value ?? (record(value[field]) ? null : value[field]);
  const caption = first([`${field}_Caption`, `${field}.Caption`, `${field}_Name`, `${field}.Name`, `${field}_Code`, `${field}.Code`])
    ?? nested.Caption ?? nested.Name ?? nested.Code ?? null;
  return { id: clean(id), caption: clean(caption) };
}

function isoCurrency(value) {
  const code = clean(value).toUpperCase();
  return ISO_CURRENCIES.has(code) ? code : null;
}

export function invoiceCurrency(invoice = {}, options = {}) {
  const source = sourceOf(invoice);
  const reference = referenceParts(source.value, "Currency_FK");
  const sourceId = source.raw ? (isoCurrency(reference.id) ? "" : reference.id) : clean(invoice.currencySourceId
    || clean(invoice.currency).match(/^VISTOS:(.+)$/)?.[1] || (isoCurrency(reference.id) ? "" : reference.id));
  const names = source.raw ? ["CurrencyCode", "Currency"] : ["currencyCode", "currency", "currency_code", "CurrencyCode", "Currency"];
  const directCodes = [...new Set([...names.map((key) => source.value[key]), reference.caption, reference.id].map(isoCurrency).filter(Boolean))];
  const mapped = options.currencyMappingVerified === true && sourceId ? isoCurrency(options.currencyCodeBySourceId?.[sourceId]) : null;
  const saved = invoice.currencyEvidence;
  const savedCode = record(saved) && saved.verified === true && clean(saved.sourceId) === sourceId
    && options.currencyMappingVerified !== false
    && ["source_iso", "verified_reference"].includes(saved.kind) ? isoCurrency(saved.code) : null;
  const codes = [...new Set([...directCodes, mapped || savedCode].filter(Boolean))];
  const conflict = codes.length > 1;
  const code = conflict ? null : codes[0] || null;
  const evidence = {
    kind: directCodes.length ? "source_iso" : mapped || savedCode ? "verified_reference" : "unverified_reference",
    source: source.raw ? "raw" : "normalized", sourceId: sourceId || null,
    code, verified: Boolean(code && !conflict), conflict,
    revision: mapped ? clean(options.currencyMappingRevision) : savedCode ? clean(saved.revision) : ""
  };
  return { currency: code || (sourceId ? `VISTOS:${sourceId}` : "UNKNOWN"), currencyCode: code,
    currencySourceId: sourceId || null, currencyVerified: evidence.verified, currencyConflict: conflict, currencyEvidence: evidence };
}

function statusName(value) {
  const text = normalizedText(value);
  if (["cancelled", "canceled", "storno", "stornovano", "stornovana", "zruseno", "zrusena"].includes(text)) return "cancelled";
  if (["disputed", "sporna", "sporne", "reklamace"].includes(text)) return "disputed";
  if (["legal_handoff", "predano_pravnikovi"].includes(text)) return "legal_handoff";
  if (["insolvency_hold", "insolvence"].includes(text)) return "insolvency_hold";
  if (["paid", "uhrazeno", "uhrazena", "zaplaceno", "zaplacena"].includes(text)) return "paid";
  return "";
}

export function invoiceSourceStatus(invoice = {}, options = {}) {
  const source = sourceOf(invoice);
  const reference = referenceParts(source.value, "Status_FK");
  const sourceId = source.raw ? reference.id : clean(invoice.statusSourceId || reference.id);
  const direct = [reference.caption, source.value.Status, source.value.InvoiceStatus, !source.raw ? invoice.status : "", statusName(reference.id) ? reference.id : ""]
    .map(clean).find((value) => value && !/^\d+$/.test(value)) || "";
  const mapped = options.statusMappingVerified === true && sourceId ? clean(options.statusCaptionBySourceId?.[sourceId]) : "";
  const saved = invoice.statusEvidence;
  const savedCaption = record(saved) && saved.verified === true && clean(saved.sourceId) === sourceId
    && options.statusMappingVerified !== false
    && ["source_caption", "verified_reference"].includes(saved.kind) ? clean(saved.caption) : "";
  const verifiedCaption = mapped || savedCaption;
  const conflict = Boolean(direct && verifiedCaption && statusName(direct) !== statusName(verifiedCaption));
  const caption = direct || verifiedCaption;
  const evidence = { kind: direct ? "source_caption" : verifiedCaption ? "verified_reference" : "unverified_reference",
    source: source.raw ? "raw" : "normalized", sourceId: sourceId || null, caption: caption || null,
    verified: Boolean(caption && !conflict), conflict,
    revision: mapped ? clean(options.statusMappingRevision) : savedCaption ? clean(saved.revision) : "" };
  return { statusSourceId: sourceId || null, statusCaption: caption || null, statusEvidence: evidence, statusConflict: conflict };
}

export function invoiceQuality(flags = [], financialQuality = {}) {
  const unique = [...new Set(flags)].sort();
  const warningFlags = unique.filter((flag) => ["UNVERIFIED_CURRENCY", "MISSING_CURRENCY"].includes(flag)
    || (flag === "MISSING_REMAINING_AMOUNT" && financialQuality.amountsKnown && !financialQuality.contradictory));
  const blockingFlags = unique.filter((flag) => !warningFlags.includes(flag));
  return { ...financialQuality, flags: unique, warningFlags, blockingFlags,
    status: blockingFlags.length ? "review" : warningFlags.length ? "warning" : "ready" };
}

export function invoiceAmounts(invoice = {}, options = {}) {
  const source = sourceOf(invoice);
  const fields = source.raw ? RAW_AMOUNT_FIELDS : NORMALIZED_AMOUNT_FIELDS;
  const total = fieldEvidence(source, fields.totalAmount, nullableInvoiceAmount);
  const paid = fieldEvidence(source, fields.paidAmount, nullableInvoiceAmount);
  const remaining = fieldEvidence(source, fields.openAmount, nullableInvoiceAmount);
  const paidFlag = fieldEvidence(source, source.raw ? ["IsPaid"] : ["isPaid", "is_paid", "IsPaid"], optionalBoolean);
  // The InvoiceIssued contract defines explicit AmountPaid:null as no recorded payment.
  // This does not apply to absent fields, generic imports or invoices already marked paid.
  if ((options.sourceContract || invoice.sourceContract) === VISTOS_INVOICE_FINANCE_CONTRACT && source.raw
    && paid.field === "AmountPaid" && paid.state === "null" && paidFlag.value === false) {
    paid.value = 0;
    paid.state = "null_no_recorded_payment";
    paid.contract = VISTOS_INVOICE_FINANCE_CONTRACT;
  }
  const totalAmount = total.value;
  const paidAmount = paid.value;
  const sourceOpenAmount = remaining.value;
  const sourcePaid = paidFlag.value;
  const computedOpenAmount = totalAmount !== null && paidAmount !== null && totalAmount >= 0 && paidAmount >= 0
    ? Math.round(Math.max(0, totalAmount - paidAmount) * 100) / 100 : null;
  const currency = invoiceCurrency(invoice, options);
  const sourceStatus = invoiceSourceStatus(invoice, options);
  const status = sourceStatus.statusEvidence.verified ? statusName(sourceStatus.statusCaption) : "";
  const tolerance = 0.01 + Number.EPSILON * Math.max(1, Math.abs(totalAmount ?? 0), Math.abs(paidAmount ?? 0));
  const flags = [];
  if (invoice.sourceDetailUnavailable === true || source.value._sourceDetailUnavailable === true) flags.push("SOURCE_DETAIL_UNAVAILABLE");
  if (totalAmount === null) flags.push("MISSING_INVOICE_AMOUNT");
  if (paidAmount === null) flags.push("MISSING_PAID_AMOUNT");
  if ([total, paid, remaining].some((item) => item.state === "invalid")) flags.push("INVALID_INVOICE_AMOUNT");
  if (paidFlag.state === "invalid") flags.push("INVALID_PAID_STATE");
  if ((totalAmount !== null && totalAmount <= 0) || (paidAmount !== null && paidAmount < 0) || (sourceOpenAmount !== null && sourceOpenAmount < 0)) flags.push("INVOICE_AMOUNT_SIGN_REVIEW");
  if (!currency.currencyVerified) flags.push(currency.currencySourceId ? "UNVERIFIED_CURRENCY" : "MISSING_CURRENCY");
  if (currency.currencyConflict) flags.push("CURRENCY_MISMATCH");
  if (sourceStatus.statusConflict) flags.push("INVOICE_STATUS_CONFLICT");

  let openAmount = sourceOpenAmount !== null && sourceOpenAmount >= 0 ? sourceOpenAmount : computedOpenAmount;
  let amountBasis = sourceOpenAmount !== null && sourceOpenAmount >= 0 ? "source_remaining" : computedOpenAmount !== null ? "derived_total_minus_paid" : "unknown";
  let contradictory = currency.currencyConflict || sourceStatus.statusConflict;
  const cancelled = status === "cancelled";
  const mismatch = !cancelled && sourceOpenAmount !== null && computedOpenAmount !== null && Math.abs(sourceOpenAmount - computedOpenAmount) > tolerance;
  if (mismatch || (!cancelled && (sourcePaid === true || status === "paid") && ((sourceOpenAmount ?? 0) > tolerance || (computedOpenAmount ?? 0) > tolerance))
    || (!cancelled && sourcePaid === false && openAmount === 0 && computedOpenAmount === 0)) {
    flags.push("INVOICE_AMOUNT_MISMATCH");
    contradictory = true;
  }
  if (sourceOpenAmount === null && sourcePaid !== true && !cancelled) flags.push("MISSING_REMAINING_AMOUNT");
  if (sourcePaid === true) {
    openAmount = 0;
    amountBasis = "source_paid_flag";
  }
  if (cancelled) {
    if ((sourceOpenAmount ?? 0) > 0) {
      flags.push("INVOICE_STATUS_AMOUNT_CONFLICT");
      contradictory = true;
    }
    openAmount = 0;
    amountBasis = "cancelled_status";
  }
  if (openAmount === null || (!cancelled && sourcePaid === null && openAmount === 0 && (computedOpenAmount === null || paidAmount === null))) flags.push("UNVERIFIED_PAYMENT_STATE");
  const amountsKnown = totalAmount !== null && paidAmount !== null && openAmount !== null && totalAmount > 0 && paidAmount >= 0
    && !flags.some((flag) => ["INVALID_INVOICE_AMOUNT", "INVALID_PAID_STATE", "INVOICE_AMOUNT_SIGN_REVIEW"].includes(flag));
  return { totalAmount, paidAmount, openAmount, sourceOpenAmount, computedOpenAmount, sourcePaid, amountBasis,
    ...currency, ...sourceStatus,
    quality: invoiceQuality(flags, { amountsKnown, contradictory, currencyVerified: currency.currencyVerified }),
    evidence: { totalAmount: total, paidAmount: paid, openAmount: remaining, isPaid: paidFlag, currency: currency.currencyEvidence, status: sourceStatus.statusEvidence } };
}

export function invoiceStatus(invoice = {}, paidAmount, _openAmount, options = {}) {
  const amounts = options.amounts || (record(paidAmount) && paidAmount.quality ? paidAmount : null) || invoiceAmounts(invoice, options);
  if (amounts.quality.contradictory) return "needs_review";
  const status = amounts.statusEvidence?.verified ? statusName(amounts.statusCaption) : "";
  if (status && status !== "paid") return status;
  if (!amounts.quality.amountsKnown) return "needs_review";
  if (amounts.sourcePaid === true || status === "paid") return "paid";
  if (amounts.sourcePaid === false) return amounts.paidAmount > 0 ? "partially_paid" : "unpaid";
  if (amounts.openAmount === 0 && amounts.paidAmount >= amounts.totalAmount) return "paid";
  if (amounts.openAmount > 0) return amounts.paidAmount > 0 ? "partially_paid" : "unpaid";
  return "needs_review";
}

export function invoiceFlags(row = {}, invoice = {}, amounts = invoiceAmounts(invoice)) {
  const flags = [...(amounts.quality?.flags || [])];
  const issue = clean(row.issue_code || row.issueCode).toUpperCase();
  // Recompute old preview issues from current data. Only an unavailable source
  // detail is independent evidence that cannot be cleared by normalization.
  if (issue === "SOURCE_DETAIL_UNAVAILABLE") flags.push(issue);
  if (!clean(invoice.vistoInvoiceId || invoice.invoiceId || invoice.id)) flags.push("MISSING_VISTOS_INVOICE_ID");
  if (!clean(invoice.invoiceNumber || invoice.invoice_number)) flags.push("MISSING_INVOICE_NUMBER");
  if (!clean(invoice.customerCompanyId || invoice.customerFk || invoice.customerId || invoice.customer_id || invoice.customerName)) flags.push("CUSTOMER_LINK_NOT_RELIABLE");
  if (!clean(invoice.dueDate || invoice.due_date)) flags.push("MISSING_DUE_DATE");
  if (!clean(invoice.variableSymbol || invoice.variable_symbol)) flags.push("MISSING_VARIABLE_SYMBOL");
  return [...new Set(flags)].sort();
}
