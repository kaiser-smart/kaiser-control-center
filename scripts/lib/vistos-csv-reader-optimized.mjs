// Private decoding component. No env, endpoint, storage or business writes.
// Consumers must keep pages unpublished until the final complete event.
export const VISTOS_CSV_LIMITS = Object.freeze({
  maxBytes: 20000000, maxChunkBytes: 65536, maxRows: 1000000,
  maxColumns: 250, maxCellChars: 100000, maxRecordChars: 1000000,
  maxPageRows: 500, maxPageBytes: 1048576,
});
const enc = new TextEncoder();
const ENCODINGS = new Set(['utf-8', 'utf-16le', 'utf-16be', 'windows-1250']);
class CsvFailure extends Error {
  constructor(code, position) { super(code); this.code = code; Object.assign(this, position); }
}
const size = value => enc.encode(JSON.stringify(value)).byteLength;
const shared = value => typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer;

function configuration(options, fail) {
  if (!options || options.format !== 'csv' || ![',', ';', '\t'].includes(options.delimiter)
    || !ENCODINGS.has(options.encoding)
    || Object.keys(options).some(k => !['format', 'delimiter', 'encoding', 'limits'].includes(k)))
    fail('vistos_csv_options_invalid');
  const limits = { ...VISTOS_CSV_LIMITS };
  if (options.limits !== undefined) {
    if (!options.limits || typeof options.limits !== 'object' || Array.isArray(options.limits))
      fail('vistos_csv_limits_invalid');
    for (const [key, value] of Object.entries(options.limits)) {
      if (!Object.prototype.hasOwnProperty.call(limits, key) || !Number.isSafeInteger(value) || value < 1 || value > limits[key])
        fail('vistos_csv_limits_invalid');
      limits[key] = value;
    }
  }
  return { format: 'csv', delimiter: options.delimiter, encoding: options.encoding, limits };
}

async function* byteChunks(source, limit, fail) {
  if (source instanceof ArrayBuffer || source instanceof Uint8Array) {
    if (shared(source.buffer)) fail('vistos_csv_source_invalid');
    const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : source;
    for (let at = 0; at < bytes.byteLength; at += limit) yield bytes.subarray(at, at + limit);
    return;
  }
  if (source && typeof source.getReader === 'function') {
    const reader = source.getReader(); let ended = false;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) { ended = true; break; }
        yield part.value;
      }
    } finally {
      if (!ended) { try { await reader.cancel(); } catch { /* preserve original failure */ } }
      reader.releaseLock();
    }
    return;
  }
  if (!source || typeof source[Symbol.asyncIterator] !== 'function') fail('vistos_csv_source_invalid');
  yield* source;
}

/**
 * Input: ArrayBuffer/Uint8Array, byte ReadableStream or async iterable.
 * Positions are 1-based physical lines / UTF-16 columns, not byte offsets.
 * sourceBytesRead is a read-ahead byte count, never an exact character offset.
 * All decoded cells remain strings, including numbers, formulas and blanks.
 */
export async function* readVistosCsv(source, options) {
  let line = 1, column = 1, recordNumber = 1, rowStartLine = 1, sourceBytesRead = 0;
  let cells = [], field = '', state = 'start', touched = false, recordChars = 0;
  const fail = (code, position = {}) => { throw new CsvFailure(code, { line, column, recordNumber,
    cellNumber: cells.length + 1, sourceBytesRead, ...position }); };
  const cfg = configuration(options, fail), { limits, delimiter, encoding } = cfg;
  let columns = null, header = null, rows = [], positions = [], rowCount = 0, pageCount = 0, pageSize = 0;
  let previousCR = false, skipLF = false, bom = null, firstText = true;
  let prefix = new Uint8Array(0), checkedPrefix = false;
  let decoder;
  try { decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }); }
  catch { fail('vistos_csv_encoding_unsupported'); }
  const metadata = { version: 'vistos-csv-v1', encoding, delimiter, parseComplete: false, writeReady: false };
  const page = (number, read, values, locations) => ({ ...metadata, type: 'page', pageNumber: number,
    sourceBytesRead: read, header: { ...header }, columns: [...columns], rows: values, positions: locations });
  let basePageSize = 0;
  function flush() {
    const out = page(++pageCount, sourceBytesRead, rows, positions);
    rows = []; positions = []; pageSize = basePageSize;
    if (size(out) > limits.maxPageBytes) fail('vistos_csv_page_limit');
    return out;
  }
  function accept(record) {
    const recordFail = code => fail(code, { recordNumber: record.position.recordNumber, line: record.position.startLine, column: 1 });
    if (columns === null) {
      columns = record.cells; header = record.position;
      if (!columns.some(v => v.length)) recordFail('vistos_csv_header_missing');
      // These maximal numeric counters bound the complete serialized event.
      basePageSize = size(page(limits.maxRows + 1, limits.maxBytes, [], []));
      pageSize = basePageSize;
      if (basePageSize > limits.maxPageBytes) recordFail('vistos_csv_page_limit');
      return [];
    }
    if (++rowCount > limits.maxRows) recordFail('vistos_csv_row_limit');
    const added = size(record.cells) + size(record.position);
    if (basePageSize + added > limits.maxPageBytes) recordFail('vistos_csv_page_limit');
    const out = [];
    if (rows.length && pageSize + added + 2 > limits.maxPageBytes) out.push(flush());
    pageSize += added + (rows.length ? 2 : 0);
    rows.push(record.cells); positions.push(record.position);
    if (rows.length === limits.maxPageRows) out.push(flush());
    return out;
  }
  function pushField() {
    if (cells.length >= limits.maxColumns) fail('vistos_csv_column_limit');
    cells.push(field); field = ''; state = 'start';
  }
  function append(c) {
    if (field.length + c.length > limits.maxCellChars) fail('vistos_csv_cell_limit');
    field += c;
  }
  function finish() {
    pushField();
    const out = { cells, position: { recordNumber, startLine: rowStartLine, endLine: line } };
    cells = []; touched = false; recordChars = 0; recordNumber++;
    return out;
  }
  function advance(c) {
    if (c === '\r') { line++; column = 1; previousCR = true; }
    else if (c === '\n') { if (!previousCR) line++; column = 1; previousCR = false; }
    else { column++; previousCR = false; }
  }
  function* textRecords(text) {
    if (firstText && text.length) {
      firstText = false;
      if (text[0] === '\uFEFF') text = text.slice(1);
    }
    const plainBoundary = /["\r\n\0,;\t]/g;
    // Code units deliberately match the documented cell and column limits.
    for (let at = 0; at < text.length; at++) {
      const c = text[at];
      if (skipLF) {
        skipLF = false;
        if (c === '\n') { advance(c); continue; }
      }
      // Copy a plain span once instead of allocating a string node per code unit.
      // Short fields keep the original path to avoid per-field regex/slice overhead.
      // Syntax, line endings and the first offending limit unit retain the slow path.
      if (field.length >= 16 && state !== 'afterQuote' && c !== delimiter && c !== '"' && c !== '\r' && c !== '\n' && c !== '\0') {
        plainBoundary.lastIndex = at;
        const boundary = plainBoundary.exec(text)?.index ?? text.length;
        const take = Math.min(boundary - at, limits.maxRecordChars - recordChars, limits.maxCellChars - field.length);
        if (take > 0) {
          append(text.slice(at, at + take)); recordChars += take;
          if (state !== 'quoted') state = 'bare';
          touched = true; column += take; previousCR = false;
          at += take - 1; continue;
        }
      }
      if (++recordChars > limits.maxRecordChars) fail('vistos_csv_record_limit');
      if (c === '\0') fail('vistos_csv_binary_character');
      let record = null;
      if (state === 'quoted') {
        if (c === '"') state = 'afterQuote';
        else append(c);
        touched = true;
      } else if (c === delimiter) {
        pushField(); touched = true;
      } else if (c === '\r' || c === '\n') {
        record = finish(); skipLF = c === '\r';
      } else if (c === '"') {
        if (state === 'start') state = 'quoted';
        else if (state === 'afterQuote') { append('"'); state = 'quoted'; }
        else fail('vistos_csv_unexpected_quote');
        touched = true;
      } else {
        if (state === 'afterQuote') fail('vistos_csv_after_quote');
        append(c); state = 'bare'; touched = true;
      }
      advance(c);
      if (record) { rowStartLine = line; yield record; }
    }
  }
  function inspectPrefix(bytes) {
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)
      fail('vistos_csv_container_unsupported');
    bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
      : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
    if (bom && bom !== encoding) fail('vistos_csv_bom_mismatch');
  }
  function decode(bytes, stream) {
    try { return decoder.decode(bytes, { stream }); }
    catch { fail('vistos_csv_encoding_invalid'); }
  }
  try {
    if ((source instanceof ArrayBuffer || source instanceof Uint8Array) && source.byteLength > limits.maxBytes)
      fail('vistos_csv_byte_limit');
    for await (const input of byteChunks(source, limits.maxChunkBytes, fail)) {
      if (!(input instanceof Uint8Array) || shared(input.buffer)) fail('vistos_csv_chunk_invalid');
      if (input.byteLength > limits.maxChunkBytes) fail('vistos_csv_chunk_limit');
      sourceBytesRead += input.byteLength;
      if (sourceBytesRead > limits.maxBytes) fail('vistos_csv_byte_limit');
      if (!input.byteLength) continue;
      const snapshot = new Uint8Array(input);
      let body = snapshot;
      if (!checkedPrefix) {
        const needed = Math.min(4 - prefix.length, snapshot.length), next = new Uint8Array(prefix.length + needed);
        next.set(prefix); next.set(snapshot.subarray(0, needed), prefix.length); prefix = next;
        body = snapshot.subarray(needed);
        if (prefix.length < 4) continue;
        inspectPrefix(prefix); checkedPrefix = true;
        for (const record of textRecords(decode(prefix, true))) for (const event of accept(record)) yield event;
      }
      for (const record of textRecords(decode(body, true))) for (const event of accept(record)) yield event;
    }
    if (!checkedPrefix) {
      inspectPrefix(prefix);
      for (const record of textRecords(decode(prefix, true))) for (const event of accept(record)) yield event;
    }
    for (const record of textRecords(decode(undefined, false))) for (const event of accept(record)) yield event;
    if (state === 'quoted') fail('vistos_csv_unclosed_quote');
    if (touched || cells.length || field.length || state === 'afterQuote') {
      for (const event of accept(finish())) yield event;
    }
    if (columns === null) fail('vistos_csv_header_missing');
    if (rows.length) yield flush();
    const complete = { ...metadata, type: 'complete', parseComplete: true, writeReady: false,
      sourceBytesRead, dataRows: rowCount, records: rowCount + 1, pages: pageCount,
      bom, columns: [...columns], header: { ...header }, sourceCoverageVerified: false };
    if (size(complete) > limits.maxPageBytes) fail('vistos_csv_page_limit');
    yield complete;
  } catch (error) {
    if (error instanceof CsvFailure) throw error;
    fail('vistos_csv_source_unavailable');
  }
}
