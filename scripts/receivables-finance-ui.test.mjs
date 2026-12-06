import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { materializeReceivablesUiSource, RECEIVABLES_UI_PATCH_URL } from './receivables-ui-source.mjs';
const source = materializeReceivablesUiSource(
  readFileSync(new URL('../src/app.js',import.meta.url),'utf8'),
  readFileSync(RECEIVABLES_UI_PATCH_URL,'utf8')
);
function block(from,to){return source.slice(source.indexOf(`function ${from}(`),source.indexOf(`function ${to}(`));}
const context=vm.createContext({Intl,Date});
vm.runInContext(block('formatReceivableMoney','receivablesStatusTone')+block('receivablesDisplayedRatingMetrics','receivablesRatingFlags')+block('receivablesIncrementalDiffChangeText','receivablesIncrementalDiffPaginationControls'),context);
const normalized=(value)=>String(value).replace(/[\u00a0\u202f]/g,' ');
test('unknown money remains unknown, exact cents and source currency labels retained',()=>{
  for(const value of [null,undefined,'',NaN,Infinity]) assert.equal(context.formatReceivableMoney(value,'CZK'),'Neověřeno');
  assert.equal(normalized(context.formatReceivableMoney(0,'CZK')),'0,00 CZK');
  assert.equal(normalized(context.formatReceivableMoney(1234.56,'EUR')),'1 234,56 EUR');
  assert.match(context.formatReceivableMoney(12,'42'),/měna ID 42 \(neověřeno\)/);
  assert.match(context.formatReceivableMoney(12),/měna neověřena/);
});
test('mixed currencies are displayed separately, never as one crown amount',()=>{
  const totals={byCurrency:[{currency:'CZK',totalOpen:20},{currency:'EUR',totalOpen:10}]};
  assert.equal(normalized(context.formatReceivableCurrencyTotals(totals,'totalOpen')),'20,00 CZK · 10,00 EUR');
  assert.equal(context.formatReceivableCurrencyTotals(undefined,'totalOpen'),'Neověřeno');
  assert.equal(context.formatReceivableCurrencyTotals({byCurrency:[]},'totalOpen'),'0,00');
});
test('historical final rating cannot override a currently paid customer',()=>{
  const displayed=context.receivablesDisplayedRatingMetrics({ratingMode:'FINAL_RATING',openAmountTotal:9000,currentOverdueBalance:8000,currentMaxDaysOverdue:45,weightedAvgDelay:10},{totalOpenAmount:0,totalOverdueAmount:0,maxDaysOverdue:0,financialTotals:{byCurrency:[]}});
  assert.equal(displayed.openAmount,0);assert.equal(displayed.overdueAmount,0);assert.equal(displayed.maxDaysOverdue,0);assert.equal(displayed.weightedAvgDelay,10);
});
test('source times use Prague and legacy database timestamps are UTC',()=>{
  assert.match(context.receivablesSyncTime('2026-12-06 00:15:00'),/1:15/);
  assert.match(context.receivablesSyncTime('2026-07-06T00:15:00Z'),/2:15/);
});

test('a review-only customer is shown as unknown, not debt-free',()=>{
  assert.match(context.formatReceivableCurrencyTotals({byCurrency:[],reviewInvoiceCount:1},'totalOpen'),/^Neověřeno/);
  assert.match(context.formatReceivableCurrencyTotals({byCurrency:[{currency:'CZK',totalOpen:20}],reviewInvoiceCount:1},'totalOpen'),/^Ověřeno: .*20,00 CZK.*ke kontrole/);
});

test('a currency correction keeps distinct before and after currency labels',()=>{
  assert.match(context.receivablesIncrementalDiffChangeText({key:'openAmount',label:'Zůstatek',before:1000,after:100},'EUR','CZK'),/CZK.*EUR/);
});
