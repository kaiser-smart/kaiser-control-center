import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  VISTOS_INVOICE_FINANCE_CONTRACT as CONTRACT, nullableInvoiceAmount, invoiceAmounts, invoiceStatus,
  invoiceFlags, invoiceQuality
} from '../functions/_lib/receivables-invoice-finance.js';
import { mapReceivablesVistosInvoice } from '../functions/_lib/receivables-vistos-preview.js';
import { buildReceivablesVistosLedgerMapping } from '../functions/_lib/receivables-vistos-ledger-mapping.js';
import { matchReceivablePayments, calculateInvoicePaymentState } from '../functions/_lib/receivables-payment-matching.js';

const raw = (extra = {}) => ({ Id: 'test-invoice', InvoiceNumber: 'INV-TEST-101', BankReference2: '101',
  Customer_FK: 'customer-test', DueDate: '2026-11-01', PriceWithTax: '100.00', AmountPaid: '0.00',
  RemainToPay: '100.00', IsPaid: false, Currency: 'CZK', ...extra });
const mapped = (extra = {}, options = {}) => mapReceivablesVistosInvoice(raw(extra), { sourceContract: CONTRACT, ...options });
const amount = (extra = {}, options = {}) => invoiceAmounts(mapped(extra, options), options);
const matchInvoice = (extra = {}) => ({ id: 'invoice-test', customerId: 'customer-test', variableSymbol: '101',
  totalAmount: 100, paidAmount: 0, openAmount: 100, status: 'unpaid', currency: 'CZK', ...extra });
const payment = (extra = {}) => ({ id: 'payment-test', variableSymbol: '101', amount: 100, currency: 'CZK', ...extra });
const financeOptions = { currencyMappingVerified: true, currencyCodeBySourceId: { 'currency-test': 'EUR' }, currencyMappingRevision: 'currency-v1',
  statusMappingVerified: true, statusCaptionBySourceId: { 'status-test': 'Storno' }, statusMappingRevision: 'status-v1' };

test('nullable parser preserves unknowns and exact decimal strings', () => {
  for (const value of [null, undefined, '', ' ', true, false, {}, 'bad', NaN, Infinity]) assert.equal(nullableInvoiceAmount(value), null);
  assert.equal(nullableInvoiceAmount('1 234,56'), 1234.56);
  assert.equal(nullableInvoiceAmount('0.00'), 0);
  assert.equal(nullableInvoiceAmount('-12.50'), -12.5);
});

test('raw source wins over legacy normalized zero and cannot be mutated', () => {
  const source = Object.freeze({ PriceWithTax: '100.00', Currency: 'CZK' });
  const result = invoiceAmounts({ totalAmount: 0, paidAmount: 0, openAmount: 0, raw: source });
  assert.equal(result.totalAmount, 100);
  assert.equal(result.paidAmount, null);
  assert.equal(result.openAmount, null);
  assert.equal(result.quality.amountsKnown, false);
});

test('documented explicit null AmountPaid with IsPaid=false means no recorded payment', () => {
  const result = amount({ AmountPaid: null });
  assert.equal(result.paidAmount, 0);
  assert.equal(result.evidence.paidAmount.state, 'null_no_recorded_payment');
  assert.equal(result.quality.status, 'ready');
});

test('the null exception never applies to an omitted field, a generic import or a paid invoice', () => {
  const missing = raw(); delete missing.AmountPaid;
  assert.equal(invoiceAmounts(mapReceivablesVistosInvoice(missing, { sourceContract: CONTRACT })).paidAmount, null);
  assert.equal(invoiceAmounts(mapReceivablesVistosInvoice(raw({ AmountPaid: null }))).paidAmount, null);
  assert.equal(amount({ AmountPaid: null, IsPaid: true, RemainToPay: 0 }).paidAmount, null);
  assert.equal(invoiceAmounts({ totalAmount: 100, paidAmount: null, isPaid: false, sourceContract: CONTRACT }).paidAmount, null);
});

test('missing remaining amount may be derived from known totals as a warning', () => {
  const source = raw({ AmountPaid: 25 }); delete source.RemainToPay;
  const invoice = mapReceivablesVistosInvoice(source, { sourceContract: CONTRACT });
  assert.equal(invoice.openAmount, 75);
  assert.equal(invoice.amountBasis, 'derived_total_minus_paid');
  assert.equal(invoice.quality.status, 'warning');
  assert.deepEqual(invoice.quality.blockingFlags, []);
});

test('a paid flag closes consistent balances and contradicting balances require review', () => {
  const paid = mapped({ AmountPaid: 100, RemainToPay: 0, IsPaid: true });
  assert.equal(invoiceStatus(paid), 'paid');
  const conflict = mapped({ IsPaid: true });
  assert.equal(invoiceStatus(conflict), 'needs_review');
  assert.ok(conflict.quality.blockingFlags.includes('INVOICE_AMOUNT_MISMATCH'));
});

test('an explicit conflicting balance is retained as evidence instead of replaced by a larger derived amount', () => {
  const result = amount({ RemainToPay: 30 });
  assert.equal(result.openAmount, 30);
  assert.equal(result.computedOpenAmount, 100);
  assert.equal(result.quality.contradictory, true);
});

test('missing paid amount and unknown paid state cannot turn a zero balance into a paid invoice', () => {
  const source = raw({ RemainToPay: 0 }); delete source.AmountPaid; delete source.IsPaid;
  const invoice = mapReceivablesVistosInvoice(source);
  assert.equal(invoiceStatus(invoice), 'needs_review');
  assert.ok(invoice.quality.blockingFlags.includes('UNVERIFIED_PAYMENT_STATE'));
});

test('small positive balances remain partially paid when IsPaid=false', () => {
  const invoice = mapped({ AmountPaid: 99.5, RemainToPay: 0.5 });
  assert.equal(invoiceStatus(invoice), 'partially_paid');
  assert.equal(invoice.quality.contradictory, false);
});

test('textual cancellation is recognized; numeric status identifiers are never guessed', () => {
  assert.equal(invoiceStatus(mapped({ Status: 'Storno', RemainToPay: 0 })), 'cancelled');
  assert.equal(invoiceStatus(mapped({ Status_FK: '42' })), 'unpaid');
});

test('numeric currency identifiers remain separate and never become an assumed ISO currency', () => {
  for (const id of ['970', '969']) {
    const result = amount({ Currency: null, Currency_FK: id });
    assert.equal(result.currency, `VISTOS:${id}`);
    assert.equal(result.currencyCode, null);
    assert.equal(result.currencyVerified, false);
    assert.deepEqual(result.quality.warningFlags, ['UNVERIFIED_CURRENCY']);
  }
});

test('verified status mapping survives normalization without rewriting the raw status', () => {
  const invoice = mapped({ Status_FK: 'status-test', RemainToPay: 0 }, financeOptions);
  assert.equal(invoice.raw.Status_FK, 'status-test');
  assert.equal(invoice.statusEvidence.revision, 'status-v1');
  assert.equal(invoiceStatus(invoice), 'cancelled');
});

test('verified cancellation with explicit zero does not invent payment or create a balance mismatch', () => {
  const invoice = mapped({ Status_FK: 'status-test', RemainToPay: 0 }, financeOptions);
  assert.equal(invoice.paidAmount, 0);
  assert.equal(invoice.quality.contradictory, false);
  assert.equal(invoice.quality.status, 'ready');
  assert.equal(invoiceStatus(mapped({ Status_FK: 'status-test', RemainToPay: 0.01 }, financeOptions)), 'needs_review');
});

test('verified currency mappings preserve proof and conflicting source ISO requires review', () => {
  const invoice = mapped({ Currency: null, Currency_FK: 'currency-test' }, financeOptions);
  assert.equal(invoice.currency, 'EUR');
  assert.equal(invoiceAmounts(invoice).currency, 'EUR');
  assert.equal(invoice.currencyEvidence.revision, 'currency-v1');
  const conflict = amount({ Currency_FK: 'currency-test' }, financeOptions);
  assert.equal(conflict.currencyCode, null);
  assert.ok(conflict.quality.blockingFlags.includes('CURRENCY_MISMATCH'));
});

test('list and detail adapters keep exact raw decimal values and share finance interpretation', () => {
  const source = raw({ PriceWithTax: '1234.56', AmountPaid: '234.56', RemainToPay: '1000.00' });
  const before = JSON.stringify(source);
  const list = mapReceivablesVistosInvoice(source, { sourceContract: CONTRACT, sourceKind: 'list' });
  const detail = mapReceivablesVistosInvoice(source, { sourceContract: CONTRACT, sourceKind: 'detail' });
  assert.equal(list.openAmount, detail.openAmount);
  assert.equal(list.openAmount, 1000);
  assert.equal(JSON.stringify(source), before);
});

test('invalid and signed amounts cannot become publishable zero balances', () => {
  for (const extra of [{ PriceWithTax: 'bad' }, { AmountPaid: -1 }, { RemainToPay: -1 }, { PriceWithTax: -10 }]) {
    assert.equal(amount(extra).quality.status, 'review');
    assert.equal(amount(extra).quality.amountsKnown, false);
  }
});

test('unavailable authoritative source details remain blocking in every consumer', () => {
  const invoice = mapped({ _sourceDetailUnavailable: true });
  assert.ok(invoice.quality.blockingFlags.includes('SOURCE_DETAIL_UNAVAILABLE'));
  const flags = invoiceFlags({ issue_code: 'SOURCE_DETAIL_UNAVAILABLE' }, mapped());
  assert.ok(invoiceQuality(flags, amount().quality).blockingFlags.includes('SOURCE_DETAIL_UNAVAILABLE'));
});

test('exact symbols do not allow cross-currency payment matching', () => {
  const result = matchReceivablePayments([matchInvoice()], [payment({ currency: 'EUR' })]);
  assert.equal(result.matches.length, 0);
  assert.equal(result.reviewQueue.length, 0);
});

test('matching needs proven ISO currency even when two unknown source IDs agree', () => {
  for (const currency of ['VISTOS:970', 'UNKNOWN', '', 'ABC']) {
    const result = matchReceivablePayments([matchInvoice({ currency })], [payment({ currency })]);
    assert.equal(result.matches.length, 0);
  }
});

test('same-currency matches retain bounded allocation and currency evidence', () => {
  const result = matchReceivablePayments([matchInvoice()], [payment({ amount: 120 })]);
  assert.equal(result.matches[0].matchedAmount, 100);
  assert.equal(result.matches[0].unallocatedAmount, 20);
  assert.equal(result.matches[0].currency, 'CZK');
});

test('unknown invoice balance never falls back to total amount for automatic matching', () => {
  for (const openAmount of [null, undefined]) assert.equal(matchReceivablePayments([matchInvoice({ openAmount })], [payment()]).matches.length, 0);
});

test('payment recomputation ignores foreign and unknown currencies', () => {
  const result = calculateInvoicePaymentState(matchInvoice(), [payment({ currency: 'EUR' }), payment({ currency: 'UNKNOWN' }), payment({ amount: 25 })]);
  assert.equal(result.paidAmount, 25);
  assert.equal(result.openAmount, 75);
  assert.equal(calculateInvoicePaymentState(matchInvoice({ currency: 'UNKNOWN' }), [payment()]).status, 'needs_review');
});

test('mapping keeps one customer currency buckets separate', () => {
  const result = buildReceivablesVistosLedgerMapping([{ invoice: mapped() }, { invoice: mapped({ Id: 'test-eur', Currency: 'EUR' }) }]);
  const candidate = result.mapping.candidates[0];
  assert.equal(candidate.openAmount, null);
  assert.equal(result.mapping.summary.totalOpenAmount, null);
  assert.deepEqual(candidate.byCurrency.map((item) => [item.currency, item.openAmount]), [['CZK', 100], ['EUR', 100]]);
});

test('unknown balances remain null while known subtotals stay visible', () => {
  const unknown = raw(); delete unknown.AmountPaid; delete unknown.RemainToPay;
  const result = buildReceivablesVistosLedgerMapping([{ invoice: mapped() }, { invoice: mapReceivablesVistosInvoice(unknown) }]);
  assert.equal(result.mapping.summary.totalOpenAmount, null);
  assert.equal(result.mapping.summary.knownOpenAmount, 100);
  assert.equal(result.mapping.summary.unknownBalanceInvoiceCount, 1);
});

test('mapping and preview agree on cancelled, paid and contradictory invoices', () => {
  const invoices = [mapped({ IsPaid: true, AmountPaid: 100, RemainToPay: 0 }), mapped({ Status: 'Storno', RemainToPay: 0 }), mapped({ IsPaid: true })];
  const result = buildReceivablesVistosLedgerMapping(invoices.map((invoice) => ({ invoice })));
  assert.deepEqual(result.mapping.candidates[0].sampleInvoices.map((invoice) => invoice.status), ['paid', 'cancelled', 'needs_review']);
  assert.equal(result.mapping.summary.unknownBalanceInvoiceCount, 1);
  assert.equal(result.mapping.summary.knownOpenAmount, 0);
});

test('a large invoice cannot hide balance discrepancies behind a percentage tolerance', () => {
  const result = amount({ PriceWithTax: 1000000, RemainToPay: 999500 });
  assert.equal(result.quality.contradictory, true);
  assert.ok(result.quality.blockingFlags.includes('INVOICE_AMOUNT_MISMATCH'));
});

test('a cancelled generic invoice with unknown paid amount never invents payment', () => {
  const invoice = mapReceivablesVistosInvoice(raw({ AmountPaid: null, RemainToPay: 0, Status: 'Storno' }));
  assert.equal(invoice.paidAmount, null);
  assert.equal(invoice.quality.contradictory, false);
  assert.ok(invoice.quality.blockingFlags.includes('MISSING_PAID_AMOUNT'));
});

test('rating cannot derive payment from foreign or unknown currency matches', async () => {
  const { deriveInvoicePaidDate } = await import('../functions/_lib/receivables-rating-engine.js');
  const invoice = matchInvoice({ dueDate: '2026-06-01', matchedPayments: [
    payment({ currency: 'EUR', bookingDate: '2026-06-02', status: 'matched' }),
    payment({ currency: 'UNKNOWN', bookingDate: '2026-06-02', status: 'matched' }),
    payment({ id: 'partial', amount: 25, bookingDate: '2026-06-02', status: 'matched' })
  ] });
  const result = deriveInvoicePaidDate(invoice);
  assert.equal(result.paidAmount, 25);
  assert.equal(result.openAmount, 75);
  assert.equal(result.status, 'partially_paid');
  assert.equal(result.matchedPaymentCount, 1);
});

test('matching rejects conflicting currency fields and normalized guesses over raw IDs', () => {
  for (const invoice of [
    matchInvoice({ currencyCode: 'EUR' }),
    matchInvoice({ raw: { Currency_FK: '970' } })
  ]) assert.equal(matchReceivablePayments([invoice], [payment()]).matches.length, 0);
});

test('corrected source fields clear stale preview issues without clearing unavailable-detail evidence', () => {
  const invoice = mapped();
  for (const issue_code of ['MISSING_TOTAL_AMOUNT', 'MISSING_DUE_DATE', 'MISSING_CUSTOMER_REFERENCE', 'MISSING_INVOICE_NUMBER', 'MISSING_VISTOS_INVOICE_ID']) {
    const flags = invoiceFlags({ preview_status: 'review', issue_code }, invoice);
    assert.equal(invoiceQuality(flags, invoiceAmounts(invoice).quality).status, 'ready');
  }
  assert.ok(invoiceFlags({ issue_code: 'SOURCE_DETAIL_UNAVAILABLE' }, invoice).includes('SOURCE_DETAIL_UNAVAILABLE'));
});

test('explicitly invalidated current references cannot reuse saved mapping proof', () => {
  const invoice = mapped({ Currency: null, Currency_FK: 'currency-test', Status_FK: 'status-test', RemainToPay: 0 }, financeOptions);
  assert.equal(invoiceAmounts(invoice).currencyCode, 'EUR');
  assert.equal(invoiceStatus(invoice), 'cancelled');
  const current = invoiceAmounts(invoice, { currencyMappingVerified: false, statusMappingVerified: false });
  assert.equal(current.currencyCode, null);
  assert.equal(current.statusEvidence.verified, false);
  assert.equal(invoiceStatus(invoice, current), 'needs_review');
});
