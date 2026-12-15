# KAI-34: bounded server-side CSV decoding

This private component prepares CSV cell arrays for later validated staging.
It is not connected to an upload endpoint, R2 bucket, importer or production
scheduler. It has no storage, network client or business-write capability.
No production deployment is part of this change.

## Contract

readVistosCsv(source, {format:'csv', encoding, delimiter, limits?}) is an async
generator. Supply an ArrayBuffer/Uint8Array, byte ReadableStream or async iterable
of Uint8Array chunks. The three format options are explicit and mandatory.
Supported delimiters are comma, semicolon and tab. Supported encodings are UTF-8,
UTF-16LE, UTF-16BE and Windows-1250, selected using their lowercase canonical
labels. Nothing infers encoding, delimiter, entity, schema, locale or time zone.

The matching initial BOM is recorded and removed from the first header cell.
A conflicting BOM is an error. Fatal decoding rejects malformed byte sequences,
including incomplete UTF-8/UTF-16 at EOF. Windows-1250 follows TextDecoder's
WHATWG mapping; a wrong but decodable explicit encoding cannot be detected from
this alone. A leading ZIP local-file signature is rejected; this is not a
general file-type detector. XLSX and other containers are unsupported.

Records follow strict quote rules: quotes start at a cell boundary, doubled
quotes represent a literal quote, and non-delimiter text after a closing quote
is rejected. CR, LF and CRLF terminate records; quoted newlines retain their
original characters. Spaces, empty records, empty cells, final empty cells,
ragged records, duplicate/empty captions, significant header suffixes, formulas,
leading zeroes and exact decimal/date text are retained. The first record is
always the header; a wholly empty header is rejected. No preamble or footer is
automatically removed. Strings are never evaluated as formulas or converted to
numbers, dates, booleans or source IDs. Fields remain positional arrays, not
objects keyed by possibly duplicate or dangerous names.

## Bounded events and completion

Page events contain columns, rows, header and per-record positions. Position
recordNumber includes the header as record 1. startLine/endLine are physical
1-based lines; error columns and character limits use UTF-16 code units.
sourceBytesRead is a bounded read-ahead byte count, NOT a character's exact byte
offset or a resumable checkpoint. Source error messages and cell contents are
not included in parser errors.

Every page has parseComplete=false and writeReady=false. Only a separate final
complete event, reached after successful source EOF, decoder flush and quote
validation, has parseComplete=true. It still has writeReady=false and
sourceCoverageVerified=false. Header-only files return the header in that event
with zero data rows. A consumer that cancels, encounters a late error or never
reads EOF has no completion proof. Staging must remain unpublished until the
whole file and all required validations complete. The event is not a proof of
source PK/FK, schema, company scope, file integrity or complete export coverage.

Chunks are copied before decoding. A byte-array source is sliced into bounded
chunks; streamed producers must supply chunks no larger than maxChunkBytes.
Backpressure does not request the next input chunk while a yielded page is
pending, though a stream producer can prefetch independently. At most one input
chunk, current record and page are retained by the decoder. Caller-retained
sources, prefetched data and pages are outside that bound. The caller must keep
the source immutable: this is not a snapshot of all future input chunks.
Cancellation closes an async source, or cancels/unlocks a ReadableStream reader.

| Limit | Hard maximum / default |
| --- | ---: |
| Source bytes | 20,000,000 |
| Stream chunk bytes | 65,536 |
| Data records (including blank/footer records) | 1,000,000 |
| Cells per record | 250 |
| Decoded cell UTF-16 units | 100,000 |
| Syntactic record UTF-16 units | 1,000,000 |
| Rows per page | 500 |
| Serialized UTF-8 JSON bytes per page event | 1,048,576 |

Limits can only be lowered. The record limit includes syntax/embedded newlines
and the terminating CR or LF; a second LF of an outer CRLF is not counted.
Oversize fields/records/headers/pages/source or chunks fail explicitly.
No truncation or silent fallback occurs. A single record/header that cannot fit
the page limit fails. complete events also obey the page byte cap.

## Integration boundary

For a bounded preview, pass {entity, columns:page.columns, rows:page.rows} to
preflightVistosExport with a trusted server-loaded schema and authoritative
scope. Do not treat caller-supplied format options or parseComplete as schema,
authorization, archive verification or permission to write.

The current preflight can classify an export footer at the last nonempty row of
its supplied slice. A future full-file staging adapter must establish the actual
global end-of-file before applying that rule; independently validating each page
does not establish that its last row is a file footer. This change deliberately
does not activate such an adapter or change existing preflight behavior.
Record positions allow later diagnostics to map page-local results to the source.

No original SHA-256 is invented from decoded text. Verified original storage,
R2 wiring and the pending KAI-33 decision are separate. Streaming decoder state
is ephemeral; resume currently requires replay from the beginning of an immutable
source. Durable staged pages, mapping, PK/FK checks and safe import cutover remain
future work, as does XLSX decoding.

## Validation

Cloud CI runs scripts/vistos-csv-reader.test.mjs inside test:vistos-module,
including exhaustive byte-boundary fixtures, Czech legacy encoding, UTF-16,
malformed/late input, all hard caps (including an actual 20,000,000-byte streamed
fixture and one-byte overflow), stream cancellation/backpressure, bounded
pages, duplicate captions and compatibility with the existing preflight.
Fixtures are synthetic and generated in the cloud. No real exports, source
records or credentials are checked into this repository.

References consulted:
- https://www.rfc-editor.org/rfc/rfc4180.html (CSV quoting; the accepted CR/LF and
  semicolon/tab dialects above are explicitly broader)
- https://encoding.spec.whatwg.org/#interface-textdecoder (fatal streaming decode
  and explicit BOM handling)
