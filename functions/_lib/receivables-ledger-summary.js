// Current invoice balances, grouped by source currency. Never add different currencies.
export const RECEIVABLES_EXCLUDED_BALANCE_STATES = [
  "paid", "overpaid", "cancelled", "void", "needs_review", "review", "unknown"
];
const monetaryKeys = ["totalOpen", "totalOverdue", "overdue1To15", "overdue16To30", "overdue31To45", "overdue46To60", "overdueOver60"];
const excluded = RECEIVABLES_EXCLUDED_BALANCE_STATES.map((value) => `'${value}'`).join(",");
const round = (value) => Math.round((Number(value) || 0) * 100) / 100;
function currencyKey(value) {
  const key = String(value ?? "").trim().toUpperCase();
  return /^\d+$/.test(key) ? `VISTOS:${key}` : key || "UNKNOWN";
}
export function receivablesCurrencyLabel(value) {
  const key = currencyKey(value);
  if (/^[A-Z]{3}$/.test(key)) return key;
  if (key.startsWith("VISTOS:")) return `měna ID ${key.slice(7)} (neověřeno)`;
  return "měna neověřena";
}
export function receivablesTotalsFromRows(rows = []) {
  const grouped = new Map();
  for (const row of rows) {
    const currency = currencyKey(row.currency);
    const group = grouped.get(currency) || {
      currency, currencyVerified: /^[A-Z]{3}$/.test(currency), currencyLabel: receivablesCurrencyLabel(currency),
      invoiceCount: 0, maxDaysOverdue: 0, missingDueDateCount: 0, oldestDueDate: null,
      ...Object.fromEntries(monetaryKeys.map((key) => [key, 0]))
    };
    for (const key of monetaryKeys) group[key] = round(group[key] + Number(row[key] || 0));
    group.invoiceCount += Number(row.invoiceCount || 0);
    group.missingDueDateCount += Number(row.missingDueDateCount || 0);
    group.maxDaysOverdue = Math.max(group.maxDaysOverdue, Number(row.maxDaysOverdue || 0));
    if (row.oldestDueDate && (!group.oldestDueDate || row.oldestDueDate < group.oldestDueDate)) group.oldestDueDate = row.oldestDueDate;
    grouped.set(currency, group);
  }
  const byCurrency = [...grouped.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return {
    byCurrency,
    mixedCurrencies: byCurrency.length > 1,
    currency: byCurrency.length === 1 ? byCurrency[0].currency : null,
    invoiceCount: byCurrency.reduce((sum, row) => sum + row.invoiceCount, 0),
    missingDueDateCount: byCurrency.reduce((sum, row) => sum + row.missingDueDateCount, 0),
    maxDaysOverdue: Math.max(0, ...byCurrency.map((row) => row.maxDaysOverdue)),
    oldestDueDate: byCurrency.map((row) => row.oldestDueDate).filter(Boolean).sort()[0] || null,
    ...Object.fromEntries(monetaryKeys.map((key) => [key, byCurrency.length > 1 ? null : byCurrency[0]?.[key] ?? 0]))
  };
}
function totalsSql(customerFilter = false) {
  return `WITH current_balances AS (
    SELECT customer_id, COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'UNKNOWN') AS currency, open_amount,
      due_date,
      CASE WHEN date(due_date) IS NOT NULL THEN MAX(0, CAST(julianday(?) - julianday(date(due_date)) AS INTEGER)) ELSE 0 END AS overdue_days
    FROM receivable_invoices
    WHERE open_amount > 0 AND COALESCE(status, 'unknown') NOT IN (${excluded})
      ${customerFilter || ""}
  ) SELECT ${customerFilter ? "customer_id," : ""} currency, COUNT(*) AS invoiceCount,
    ROUND(SUM(open_amount), 2) AS totalOpen,
    ROUND(SUM(CASE WHEN overdue_days > 0 THEN open_amount ELSE 0 END), 2) AS totalOverdue,
    ROUND(SUM(CASE WHEN overdue_days BETWEEN 1 AND 15 THEN open_amount ELSE 0 END), 2) AS overdue1To15,
    ROUND(SUM(CASE WHEN overdue_days BETWEEN 16 AND 30 THEN open_amount ELSE 0 END), 2) AS overdue16To30,
    ROUND(SUM(CASE WHEN overdue_days BETWEEN 31 AND 45 THEN open_amount ELSE 0 END), 2) AS overdue31To45,
    ROUND(SUM(CASE WHEN overdue_days BETWEEN 46 AND 60 THEN open_amount ELSE 0 END), 2) AS overdue46To60,
    ROUND(SUM(CASE WHEN overdue_days > 60 THEN open_amount ELSE 0 END), 2) AS overdueOver60,
    MAX(overdue_days) AS maxDaysOverdue,
    SUM(CASE WHEN date(due_date) IS NULL THEN 1 ELSE 0 END) AS missingDueDateCount,
    MIN(CASE WHEN overdue_days > 0 THEN due_date END) AS oldestDueDate
  FROM current_balances GROUP BY ${customerFilter ? "customer_id," : ""} currency`;
}
function withReviewCoverage(totals, count) {
  const reviewInvoiceCount = Number(count || 0);
  return { ...totals, reviewInvoiceCount, complete: reviewInvoiceCount === 0,
    ...(reviewInvoiceCount ? Object.fromEntries(monetaryKeys.map((key) => [key, null])) : {}) };
}
export async function getReceivablesLedgerTotals(db, today) {
  const [balances, review] = await Promise.all([
    db.prepare(totalsSql()).bind(today).all(),
    db.prepare("SELECT COUNT(*) AS count FROM receivable_invoices WHERE status IN ('needs_review','review','unknown')").first()
  ]);
  return { ...withReviewCoverage(receivablesTotalsFromRows(balances.results || []), review?.count), asOfDate: today, source: "current_invoice_ledger" };
}
export async function getReceivablesCustomerTotals(db, customerIds = [], today) {
  const ids = [...new Set(customerIds.filter(Boolean))];
  const rowsByCustomer = new Map(ids.map((id) => [id, []]));
  const reviewsByCustomer = new Map();
  for (let start = 0; start < ids.length; start += 90) {
    const chunk = ids.slice(start, start + 90);
    const sql = totalsSql(`AND customer_id IN (${chunk.map(() => "?").join(",")})`);
    const [result, reviews] = await Promise.all([
      db.prepare(sql).bind(today, ...chunk).all(),
      db.prepare(`SELECT customer_id, COUNT(*) AS count FROM receivable_invoices
        WHERE status IN ('needs_review','review','unknown') AND customer_id IN (${chunk.map(() => "?").join(",")})
        GROUP BY customer_id`).bind(...chunk).all()
    ]);
    for (const row of result.results || []) rowsByCustomer.get(row.customer_id)?.push(row);
    for (const row of reviews.results || []) reviewsByCustomer.set(row.customer_id, Number(row.count));
  }
  return new Map([...rowsByCustomer].map(([id, rows]) => [id, {
    ...withReviewCoverage(receivablesTotalsFromRows(rows), reviewsByCustomer.get(id)), asOfDate: today, source: "current_invoice_ledger"
  }]));
}
