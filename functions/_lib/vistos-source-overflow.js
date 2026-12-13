// Target-only, immutable storage for source fields that cannot fit a D1 row.
// Logical JSON is never parsed and reserialized here. Hashes cover its exact UTF-8 bytes.
export const VISTOS_SOURCE_CHUNKS_TABLE = 'vistos_source_field_chunks';
export const VISTOS_PHYSICAL_BYTES = 2000000;
export const VISTOS_LOGICAL_BYTES = 4000000;
export const VISTOS_CHUNK_BYTES = 262144;
const CHUNKS_PER_READ = 4;
const MARKER_STORAGE = 'd1-chunks-v1';
const MARKER_KEYS = ['$vistosFields','storage','recordId','installation','sha256','byteLength','chunkCount'];
const encoder = new TextEncoder();
const fail = code => { throw Object.assign(new Error(code), {code, status: 409}); };
const invalid = () => fail('vistos_source_overflow_invalid');

export async function assertVistosSourceChunkSchema(database) {
  const {results = []} = await database.prepare('PRAGMA table_info(' + VISTOS_SOURCE_CHUNKS_TABLE + ')').all();
  const expected = [
    ['record_id','TEXT',1,1], ['installation','TEXT',1,0], ['fields_sha256','TEXT',1,2],
    ['chunk_index','INTEGER',1,3], ['payload','BLOB',1,0]
  ];
  if (JSON.stringify(results.map(row => [row.name,String(row.type).toUpperCase(),row.notnull,row.pk])) !== JSON.stringify(expected)) fail('vistos_source_overflow_schema_invalid');
}

export async function sourceFieldsHash(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export function sourceValueBytes(value) {
  if (value === null) return 0;
  if (typeof value !== 'string' && typeof value !== 'number') fail('vistos_archive_value_unsupported');
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) fail('vistos_archive_integer_unsafe');
  return encoder.encode(String(value)).byteLength;
}
export function hasReservedSourceFields(value) {
  if (typeof value !== 'string' || !value.includes('"$vistosFields"')) return false;
  let parsed; try { parsed = JSON.parse(value); } catch { return false; }
  return parsed !== null && typeof parsed === 'object' && parsed.$vistosFields === 2;
}
export function sourceOverflowMarker(value) {
  if (!hasReservedSourceFields(value)) return null;
  let marker; try { marker = JSON.parse(value); } catch { return invalid(); }
  if (Array.isArray(marker) || Object.keys(marker).length !== MARKER_KEYS.length ||
      MARKER_KEYS.some(key => !Object.hasOwn(marker, key)) || marker.storage !== MARKER_STORAGE ||
      typeof marker.recordId !== 'string' || !marker.recordId || marker.recordId.length > 1024 ||
      typeof marker.installation !== 'string' || !marker.installation || marker.installation.length > 1024 ||
      !/^[a-f0-9]{64}$/.test(marker.sha256 || '') || !Number.isSafeInteger(marker.byteLength) ||
      marker.byteLength < 1 || marker.byteLength > VISTOS_LOGICAL_BYTES ||
      marker.chunkCount !== Math.ceil(marker.byteLength / VISTOS_CHUNK_BYTES)) return invalid();
  const canonical = Object.fromEntries(MARKER_KEYS.map(key => [key, marker[key]]));
  if (JSON.stringify(canonical) !== value) return invalid();
  return marker;
}
function blobBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (!Array.isArray(value) || value.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) return invalid();
  return Uint8Array.from(value);
}
function decodeExact(bytes) {
  let text; try { text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes); } catch { return invalid(); }
  const roundtrip = encoder.encode(text);
  if (roundtrip.length !== bytes.length || roundtrip.some((byte, index) => byte !== bytes[index])) return invalid();
  return text;
}

// The original source is never treated as encoded storage, including marker-looking
// provider data. BLOB slices preserve NUL and Unicode across arbitrary byte boundaries.
export async function readLargeSourceFields(database, {id, installation, byteLength}) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > VISTOS_LOGICAL_BYTES) fail('vistos_archive_row_too_large');
  const bytes = new Uint8Array(byteLength), count = Math.ceil(byteLength / VISTOS_CHUNK_BYTES);
  for (let start = 0; start < count; start += CHUNKS_PER_READ) {
    const indexes = Array.from({length:Math.min(CHUNKS_PER_READ, count-start)}, (_, index) => start+index);
    const {results = []} = await database.prepare(
      'SELECT CAST(parts.value AS INTEGER) AS chunk_index,substr(CAST(records.fields_json AS BLOB),CAST(parts.value AS INTEGER)*?+1,?) AS payload ' +
      "FROM vistos_source_records AS records JOIN json_each(?) AS parts WHERE records.id=? AND records.installation=? AND TYPEOF(records.fields_json)='text' AND LENGTH(CAST(records.fields_json AS BLOB))=? ORDER BY CAST(parts.value AS INTEGER)"
    ).bind(VISTOS_CHUNK_BYTES, VISTOS_CHUNK_BYTES, JSON.stringify(indexes), id, installation, byteLength).all();
    if (results.length !== indexes.length) fail('vistos_archive_source_changed');
    for (let index = 0; index < results.length; index++) {
      const row = results[index], expected = indexes[index], chunk = blobBytes(row.payload);
      const length = Math.min(VISTOS_CHUNK_BYTES, byteLength-expected*VISTOS_CHUNK_BYTES);
      if (row.chunk_index !== expected || chunk.byteLength !== length) fail('vistos_archive_source_changed');
      bytes.set(chunk, expected*VISTOS_CHUNK_BYTES);
    }
  }
  return decodeExact(bytes);
}

export async function hydrateVistosFieldsValue(database, value, {id, installation} = {}) {
  const marker = sourceOverflowMarker(value);
  if (!marker) return value;
  if (marker.recordId !== id || marker.installation !== installation) return invalid();
  await assertVistosSourceChunkSchema(database);
  const bytes = new Uint8Array(marker.byteLength);
  for (let start = 0; start < marker.chunkCount; start += CHUNKS_PER_READ) {
    const count = Math.min(CHUNKS_PER_READ, marker.chunkCount-start);
    const final = start+count === marker.chunkCount;
    const {results = []} = await database.prepare(
      'SELECT installation,chunk_index,payload FROM ' + VISTOS_SOURCE_CHUNKS_TABLE +
      ' WHERE record_id=? AND fields_sha256=? AND chunk_index>=? ORDER BY chunk_index LIMIT ?'
    ).bind(id, marker.sha256, start, count+(final?1:0)).all();
    if (results.length !== count) return invalid();
    for (let index = 0; index < results.length; index++) {
      const row = results[index], expected = start+index, chunk = blobBytes(row.payload);
      const length = Math.min(VISTOS_CHUNK_BYTES, marker.byteLength-expected*VISTOS_CHUNK_BYTES);
      if (row.installation !== installation || row.chunk_index !== expected || chunk.byteLength !== length) return invalid();
      bytes.set(chunk, expected*VISTOS_CHUNK_BYTES);
    }
  }
  if (await sourceFieldsHash(bytes) !== marker.sha256) return invalid();
  // One level only: a marker-looking original remains original data.
  return decodeExact(bytes);
}

// Statements precede the parent record and retain exactly the same lease/CAS guard.
// On a retry, an existing identical chunk is accepted; divergent bytes abort the batch.
export async function prepareVistosSourceStorage(database, record, {columns, guardSql, guardValues = [], allowOverflow = false} = {}) {
  const rawBytes = columns.reduce((total, column) => total+sourceValueBytes(record[column]), 0);
  const reserved = hasReservedSourceFields(record.fields_json);
  if (rawBytes <= VISTOS_PHYSICAL_BYTES && !reserved) return {record, statements:[], marker:null, byteCount:rawBytes};
  if (!allowOverflow) fail('vistos_source_overflow_storage_required');
  if (typeof record.fields_json !== 'string') fail('vistos_archive_value_unsupported');
  const bytes = encoder.encode(record.fields_json), rest = rawBytes-bytes.byteLength;
  if (rawBytes > VISTOS_LOGICAL_BYTES || bytes.byteLength < 1 || bytes.byteLength > VISTOS_LOGICAL_BYTES ||
      rest > VISTOS_PHYSICAL_BYTES || encoder.encode(JSON.stringify(columns.map(column => record[column]))).byteLength+2 > VISTOS_LOGICAL_BYTES) fail('vistos_archive_row_too_large');
  if (decodeExact(bytes) !== record.fields_json) return invalid();
  const marker = {$vistosFields:2, storage:MARKER_STORAGE, recordId:record.id, installation:record.installation,
    sha256:await sourceFieldsHash(bytes), byteLength:bytes.byteLength, chunkCount:Math.ceil(bytes.byteLength/VISTOS_CHUNK_BYTES)};
  const stored = {...record, fields_json:JSON.stringify(marker)};
  sourceOverflowMarker(stored.fields_json);
  const physicalBytes = columns.reduce((total, column) => total+sourceValueBytes(stored[column]), 0);
  if (physicalBytes > VISTOS_PHYSICAL_BYTES) fail('vistos_archive_row_too_large');
  if (typeof database.assertVistosSourceChunkSchema === 'function') await database.assertVistosSourceChunkSchema();
  else await assertVistosSourceChunkSchema(database);
  const statements = [];
  let byteCount = physicalBytes;
  for (let index = 0; index < marker.chunkCount; index++) {
    const chunk = bytes.slice(index*VISTOS_CHUNK_BYTES, Math.min(bytes.length, (index+1)*VISTOS_CHUNK_BYTES));
    const args = [record.id, record.installation, marker.sha256, index, chunk.buffer, ...guardValues];
    byteCount += chunk.byteLength+sourceValueBytes(record.id)+sourceValueBytes(record.installation)+marker.sha256.length+String(index).length;
    statements.push(database.prepare(
      'INSERT INTO ' + VISTOS_SOURCE_CHUNKS_TABLE + '(record_id,installation,fields_sha256,chunk_index,payload) SELECT ?,?,?,?,? WHERE ' + guardSql +
      ' ON CONFLICT(record_id,fields_sha256,chunk_index) DO UPDATE SET payload=CASE WHEN installation=excluded.installation AND payload=excluded.payload THEN payload ELSE NULL END'
    ).bind(...args));
  }
  if (byteCount > VISTOS_LOGICAL_BYTES) fail('vistos_archive_row_too_large');
  return {record:stored, statements, marker, byteCount};
}
export function sourceOverflowProof(marker) {
  return JSON.stringify([marker.recordId, marker.installation, marker.sha256, marker.byteLength, marker.chunkCount]);
}
