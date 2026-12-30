import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { readVistosCsv, VISTOS_CSV_LIMITS } from './lib/vistos-csv-reader-optimized.mjs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const {preflightVistosExport}=await import(pathToFileURL(join(process.env.VISTOS_BOUND_FIXTURES,'validator/functions/_lib/vistos-export-preflight.js')).href);
globalThis.crypto ||= webcrypto;
const encode = value => new TextEncoder().encode(value);
const options = { format: 'csv', encoding: 'utf-8', delimiter: ';' };
async function collect(source, patch = {}) {
  const events = [];
  for await (const event of readVistosCsv(typeof source === 'string' ? encode(source) : source, { ...options, ...patch })) events.push(event);
  return { events, pages: events.filter(e => e.type === 'page'), complete: events.at(-1),
    rows: events.filter(e => e.type === 'page').flatMap(p => p.rows) };
}
async function* chunks(bytes, width = 1) {
  for (let at = 0; at < bytes.length; at += width) yield bytes.subarray(at, at + width);
}
async function reject(source, code, patch = {}) {
  const events = [];
  await assert.rejects(async () => {
    for await (const event of readVistosCsv(typeof source === 'string' ? encode(source) : source, { ...options, ...patch })) events.push(event);
  }, error => {
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.ok(Number.isInteger(error.line) && error.line >= 1);
    assert.ok(Number.isInteger(error.column) && error.column >= 1);
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    return true;
  });
  assert.equal(events.some(e => e.parseComplete), false);
  return events;
}
function utf16(text, be = false) {
  const bytes = new Uint8Array(text.length * 2);
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    bytes[at * 2 + (be ? 1 : 0)] = unit & 255;
    bytes[at * 2 + (be ? 0 : 1)] = unit >>> 8;
  }
  return bytes;
}

test('retains all textual values, duplicate captions, suffixes and dangerous object keys', async () => {
  const r = await collect('Id;Uhrazeno;Uhrazeno;Uhrazeno (1);__proto__;Name\n0001;True;False;-001,2300;constructor;  Žluťoučký  \n');
  assert.deepEqual(r.pages[0].columns, ['Id', 'Uhrazeno', 'Uhrazeno', 'Uhrazeno (1)', '__proto__', 'Name']);
  assert.deepEqual(r.rows[0], ['0001', 'True', 'False', '-001,2300', 'constructor', '  Žluťoučký  ']);
  assert.equal(r.complete.parseComplete, true); assert.equal(r.complete.writeReady, false);
  assert.equal(r.complete.sourceCoverageVerified, false);
});
test('quoted delimiters, doubled quotes, formulas and embedded CRLF retain their meaning', async () => {
  const r = await collect('Id;Name\r\n1;"a;b ""quoted""\r\nnext"\r\n2;=SUM(A1:A2)');
  assert.deepEqual(r.rows, [['1', 'a;b "quoted"\r\nnext'], ['2', '=SUM(A1:A2)']]);
  assert.deepEqual(r.pages[0].positions, [
    {recordNumber:2,startLine:2,endLine:3}, {recordNumber:3,startLine:4,endLine:4}]);
});
test('every byte boundary in a Unicode, BOM, quote and CRLF fixture gives identical rows', async () => {
  const bytes = encode('\uFEFFId;Name\r\n1;"č😀;""quoted""\r\nř"\r\n2;x\r\n');
  const expected = await collect(bytes);
  for (let cut = 0; cut <= bytes.length; cut++) {
    const source = (async function* () { yield bytes.subarray(0, cut); yield bytes.subarray(cut); })();
    const actual = await collect(source);
    assert.deepEqual(actual.rows, expected.rows, 'split ' + cut);
    assert.deepEqual(actual.pages[0].positions, expected.pages[0].positions);
    assert.equal(actual.complete.bom, 'utf-8');
    assert.equal(actual.complete.sourceBytesRead, bytes.length);
  }
  assert.deepEqual((await collect(chunks(bytes))).rows, expected.rows);
});
for (const [encoding, be] of [['utf-16le', false], ['utf-16be', true]]) {
  test(encoding + ' preserves surrogate pairs and CRLF across single-byte chunks', async () => {
    const bytes = utf16('\uFEFFId;Name\r\n1;Ž😀\r\n', be);
    const r = await collect(chunks(bytes), { encoding });
    assert.deepEqual(r.rows, [['1', 'Ž😀']]); assert.equal(r.complete.bom, encoding);
  });
}
test('explicit Windows-1250 preserves Czech text without guessing', async () => {
  const body = Uint8Array.from([...encode('Id;Name\n1;'), 0x8e,0x6c,0x75,0x9d,0x6f,0x75,0xe8,0x6b,0xfd,0x20,0x6b,0xf9,0xf2]);
  assert.deepEqual((await collect(chunks(body), { encoding:'windows-1250' })).rows, [['1','Žluťoučký kůň']]);
});
for (const delimiter of [',', ';', '\t']) {
  test('explicit delimiter ' + JSON.stringify(delimiter), async () => {
    assert.deepEqual((await collect('Id' + delimiter + 'Value\n1' + delimiter + '"a' + delimiter + 'b"', {delimiter})).rows,
      [['1', 'a' + delimiter + 'b']]);
  });
}
for (const ending of ['\n', '\r', '\r\n']) {
  test('physical lines and no phantom trailing row for ' + JSON.stringify(ending), async () => {
    const r = await collect(chunks(encode('Id' + ending + '1' + ending)));
    assert.deepEqual(r.rows, [['1']]); assert.equal(r.complete.records, 2);
    assert.equal(r.pages[0].positions[0].startLine, 2);
  });
}
test('retains empty records, empty quoted cells, spaces, zero and ragged rows', async () => {
  const r = await collect('Id;Name\n\n""\n \n0;\n1;x;extra\n');
  assert.deepEqual(r.rows, [[''], [''], [' '], ['0',''], ['1','x','extra']]);
});
test('header-only files complete without inventing a data row', async () => {
  const r = await collect('Id;Name');
  assert.equal(r.pages.length, 0); assert.equal(r.complete.dataRows, 0);
  assert.deepEqual(r.complete.columns, ['Id','Name']);
});
test('sep preambles and export footers remain source rows instead of being silently dropped', async () => {
  const r = await collect('sep=;\nId;Name\n1;x\nVyexportováno z Vistosu dne 15. 12. 2026 v 12:00');
  assert.deepEqual(r.complete.columns, ['sep=','']);
  assert.equal(r.rows.length, 3); assert.ok(r.rows.at(-1)[0].startsWith('Vyexportováno'));
});
test('only the initial matching BOM is removed; an embedded BOM is data', async () => {
  const r = await collect('\uFEFFId;Name\n1;\uFEFFx');
  assert.equal(r.rows[0][1], '\uFEFFx'); assert.equal(r.complete.bom, 'utf-8');
});
test('subarray and ArrayBuffer sources read exactly the supplied view', async () => {
  const bytes = encode('XId\n1Y'), view = bytes.subarray(1, bytes.length - 1);
  assert.deepEqual((await collect(view)).rows, [['1']]);
  assert.deepEqual((await collect(view.slice().buffer)).rows, [['1']]);
});
for (const [source, code] of [
  ['Id\nabc"PRIVATE', 'vistos_csv_unexpected_quote'],
  ['Id\n"PRIVATE"x', 'vistos_csv_after_quote'],
  ['Id\n"PRIVATE" ', 'vistos_csv_after_quote'],
  ['Id\n"PRIVATE', 'vistos_csv_unclosed_quote'],
  ['Id\nPRIVATE\0', 'vistos_csv_binary_character'],
  ['', 'vistos_csv_header_missing'],
  ['\n1', 'vistos_csv_header_missing'],
]) test('rejects ' + code + ' without content leakage', async () => { await reject(source, code); });
for (const [body, encoding, code] of [
  [Uint8Array.of(0xef,0xbb,0xbf,0x49), 'windows-1250', 'vistos_csv_bom_mismatch'],
  [utf16('\uFEFFId\n1'), 'utf-8', 'vistos_csv_bom_mismatch'],
  [Uint8Array.of(0x49,0,0x64,0,0x0a,0,0,0xd8), 'utf-16le', 'vistos_csv_encoding_invalid'],
  [Uint8Array.of(0x49,0x64,0x0a,0xc3), 'utf-8', 'vistos_csv_encoding_invalid'],
  [Uint8Array.of(0x49,0x64,0x0a,0xc3,0x28), 'utf-8', 'vistos_csv_encoding_invalid'],
  [Uint8Array.of(0x50,0x4b,0x03,0x04,0), 'utf-8', 'vistos_csv_container_unsupported'],
]) test('rejects invalid bytes / encoding contract: ' + encoding + ' ' + code, async () => {
  await reject(chunks(body), code, { encoding });
});
test('page row and byte caps are enforced on complete UTF-8 JSON events', async () => {
  const r = await collect('Id;Name\n' + Array.from({length:80}, (_,i) => i + ';' + 'č'.repeat(20)).join('\n'),
    { limits:{maxPageRows:7,maxPageBytes:1024} });
  assert.equal(r.rows.length, 80); assert.ok(r.pages.length > 10);
  for (const p of r.pages) {
    assert.ok(p.rows.length <= 7); assert.ok(encode(JSON.stringify(p)).length <= 1024);
    assert.equal(p.parseComplete, false); assert.equal(p.writeReady, false);
  }
});
for (const [source, limits, code] of [
  ['Id\n1', {maxBytes:3}, 'vistos_csv_byte_limit'],
  ['Id\n1\n2', {maxRows:1}, 'vistos_csv_row_limit'],
  ['Id;Name\n1;x', {maxColumns:1}, 'vistos_csv_column_limit'],
  ['Id\n123', {maxCellChars:2}, 'vistos_csv_cell_limit'],
  ['Id\n1234', {maxRecordChars:3}, 'vistos_csv_record_limit'],
  ['Id\n' + 'x'.repeat(1000), {maxPageBytes:512}, 'vistos_csv_page_limit'],
  ['H'.repeat(1000) + '\n1', {maxPageBytes:512}, 'vistos_csv_page_limit'],
]) test('enforces ' + code, async () => { await reject(source, code, {limits}); });
test('byte and chunk limits also apply to asynchronous streams', async () => {
  await reject(chunks(encode('Id\n1'), 4), 'vistos_csv_chunk_limit', {limits:{maxChunkBytes:2}});
  await reject(chunks(encode('Id\n1')), 'vistos_csv_byte_limit', {limits:{maxBytes:3}});
});
test('options cannot raise caps or add prototype/unknown keys and never touch input on failure', async () => {
  let touched = false;
  const source = { async *[Symbol.asyncIterator]() { touched=true; yield encode('Id\n1'); } };
  for (const patch of [{format:'xlsx'}, {encoding:undefined}, {delimiter:'|'}, {foo:1}])
    await reject(source, 'vistos_csv_options_invalid', patch);
  for (const limits of [{maxRows:VISTOS_CSV_LIMITS.maxRows + 1},{maxRows:0},{maxRows:1.5},
    {unknown:1},JSON.parse('{"__proto__":1}')])
    await reject(source, 'vistos_csv_limits_invalid', {limits});
  assert.equal(touched,false);
});
test('source type and chunk type errors are explicit', async () => {
  await reject(123, 'vistos_csv_source_invalid');
  await reject((async function*(){yield 'PRIVATE';})(), 'vistos_csv_chunk_invalid');
});
test('late syntax and UTF-8 failures never confirm pages already emitted', async () => {
  for (const tail of [encode('3;"PRIVATE'), Uint8Array.of(0xc3)]) {
    const source=(async function*(){yield encode('Id;Name\n1;a\n2;b\n');yield tail;})();
    const events=await reject(source, tail[0]===0xc3?'vistos_csv_encoding_invalid':'vistos_csv_unclosed_quote',
      {limits:{maxPageRows:1}});
    assert.equal(events.length,2); assert.ok(events.every(e=>e.parseComplete===false));
  }
});
test('source transport failure is scrubbed and cannot emit completion', async () => {
  const source=(async function*(){yield encode('Id\n1\n');throw Error('PRIVATE_TOKEN');})();
  const events=await reject(source,'vistos_csv_source_unavailable',{limits:{maxPageRows:1}});
  assert.equal(events.length,1);
});
test('backpressure reads only a bounded chunk and closes the async source on consumer cancellation', async () => {
  let reads=0,closed=false;
  const source=(async function*(){try{for(const text of ['Id\n','1\n','2\n','3\n']){reads++;yield encode(text);}}finally{closed=true;}})();
  for await(const p of readVistosCsv(source,{...options,limits:{maxPageRows:1}})){
    assert.equal(p.type,'page');assert.equal(reads,2);break;
  }
  assert.equal(closed,true);
});
test('ReadableStream cancellation releases its reader lock', async () => {
  let cancelled=false;
  const source=new ReadableStream({pull(controller){controller.enqueue(encode('Id\n1\n'));},cancel(){cancelled=true;}},{highWaterMark:0});
  for await(const p of readVistosCsv(source,{...options,limits:{maxPageRows:1}})){assert.equal(p.type,'page');break;}
  assert.equal(cancelled,true);assert.equal(source.locked,false);
});
test('mutable emitted columns cannot alter later pages or completion', async () => {
  const seen=[];
  for await(const p of readVistosCsv(encode('Id;Name\n1;a\n2;b'),{...options,limits:{maxPageRows:1}})){
    seen.push(p.columns[0]);p.columns[0]='MUTATED';
  }
  assert.deepEqual(seen,['Id','Id','Id']);
});
test('bounded page plugs into the existing preflight without granting write readiness', async () => {
  const r=await collect('Id;Name\n1;Synthetic\n2;Synthetic 2\n');
  const schema={verified:true,entity:'Company',revision:'synthetic-v1',fields:[
    {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']}]};
  const page=r.pages[0], preflight=await preflightVistosExport({entity:'Company',columns:page.columns,rows:page.rows},schema);
  assert.equal(preflight.summary.validRows,2);assert.equal(preflight.summary.uniqueIdentities,2);
  assert.equal(preflight.operationPolicy.productionWrite,false);assert.equal(r.complete.writeReady,false);
  const duplicate=await collect('Id;Id\n1;2');
  const blocked=await preflightVistosExport({entity:'Company',columns:duplicate.pages[0].columns,rows:duplicate.rows},schema);
  assert.equal(blocked.canStage,false);assert.ok(blocked.issueCounts.byCode.duplicate_column_header);
});
test('record-limit errors point to the offending record rather than the following line', async () => {
  await assert.rejects(collect('Id\n1\n2\n',{limits:{maxRows:1}}),e=>e.code==='vistos_csv_row_limit'&&e.recordNumber===3&&e.line===3);
});
test('default pages stay bounded across 2000 generated rows without collecting the source', async () => {
  const source=(async function*(){yield encode('Id;Name\n');for(let i=1;i<=2000;i++)yield encode(i+';Synthetic\n');})();
  let pages=0,rows=0,complete;
  for await(const event of readVistosCsv(source,options)){
    if(event.type==='page'){pages++;rows+=event.rows.length;assert.ok(event.rows.length<=500);}
    else complete=event;
  }
  assert.equal(rows,2000);assert.equal(pages,4);assert.equal(complete.dataRows,2000);
});

test('streams exactly 20,000,000 bytes in bounded pages and rejects the next byte without completion', async () => {
  const full=encode('000001;'+'x'.repeat(7992)+'\n');
  const tail=encode('000001;'+'x'.repeat(7984)+'\n');
  assert.equal(8+2499*full.length+tail.length,VISTOS_CSV_LIMITS.maxBytes);
  const source=extra=>(async function*(){
    yield encode('Id;Name\n');
    for(let i=0;i<2499;i++)yield full;
    yield tail;
    if(extra)yield Uint8Array.of(0x58);
  })();
  let total=0,last,largestPage=0;
  for await(const event of readVistosCsv(source(false),options)){
    if(event.type==='page'){
      total+=event.rows.length;largestPage=Math.max(largestPage,encode(JSON.stringify(event)).length);
      assert.ok(event.rows.length<=500);
    }else last=event;
  }
  assert.equal(total,2500);assert.equal(last.sourceBytesRead,20000000);
  assert.equal(last.parseComplete,true);assert.ok(largestPage<=1048576);
  let completions=0;
  await assert.rejects(async()=>{
    for await(const event of readVistosCsv(source(true),options))if(event.type==='complete')completions++;
  },e=>e.code==='vistos_csv_byte_limit'&&e.sourceBytesRead===20000001);
  assert.equal(completions,0);
});
