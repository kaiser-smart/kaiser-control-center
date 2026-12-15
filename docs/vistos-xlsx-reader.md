# KAI-36: private bounded XLSX decoder

readVistosXlsx(bytes, {sheetName, limits?}) reads an explicit worksheet from an
OOXML Transitional .xlsx ZIP package. This is a new private server component,
independent of the existing CCS-specific XLSX reader. It is not imported by a
production endpoint, bound to storage or connected to an importer. It has no
network client, file extraction, formula engine or business-write capability.

## Source and ZIP limits

Input is an ArrayBuffer or Uint8Array. It is bounded to 20,000,000 bytes and
snapshotted before awaits. Shared buffers are rejected. Unlike the CSV reader,
this initial XLSX decoder buffers the bounded ZIP input and one bounded part;
it is not a streaming arbitrary-size Excel engine.

Only contiguous, single-disk, non-ZIP64 ZIP records using stored or raw-deflate
compression are accepted. Central and local names, methods, flags, timestamps,
lengths and CRC fields must agree (zero local sizes/CRC are allowed with a
matching data descriptor). Index bounds, descriptors, duplicate names, overlaps,
gaps and unsafe/ambiguous part names are checked. No ZIP entry is extracted to
a filesystem. UTF-8/ASCII OPC part names are restricted to ASCII safe paths.

| Limit | Hard maximum / default |
| --- | ---: |
| Compressed input bytes | 20,000,000 |
| ZIP entries | 256 |
| Uncompressed bytes per part | 8,388,608 |
| Sum of declared uncompressed part bytes | 67,108,864 |
| Declared expansion ratio per part | 200 |
| Worksheets | 32 |
| Observed rows in selected sheet | 100,000 |
| Cells/column index per row | 250 |
| Decoded cell UTF-16 units | 100,000 |
| Raw + decoded textual row units | 1,000,000 |
| Shared string entries / aggregate UTF-16 units | 100,000 / 4,000,000 |
| Cell styles and custom formats | 4,096 each |
| XML element nodes per part / depth | 1,000,000 / 32 |
| XML token text/attribute UTF-16 units | 200,000 |
| Rows per page / serialized page JSON UTF-8 bytes | 500 / 1,048,576 |

Limits may only be lowered. Inflation is read under actual-output limits before
concatenation and size/CRC verification, including when directory sizes are
forged. No malformed or oversize part is silently truncated. Input bytes plus
decompression chunks, one decoded part, bounded shared strings and page state
are retained; this is a bounded-buffer design, not a measured Workers memory
benchmark. Caller input and yielded pages can add caller-retained memory.
Runtime memory/CPU/concurrency acceptance remains necessary before activation.

CRC is verified on every part actually read: content types, all relationships,
workbook, optional strings/styles and the selected sheet. Unselected worksheets,
themes and other unused payloads are not inflated or CRC-verified. The final
integrityScope explicitly says directory_and_read_parts. Raw file SHA-256 and
whole-package integrity/archival proof remain the R2 layer's responsibility.
CRC protects integrity against corruption, not authenticity.

## XML and OOXML subset

XML parts must be UTF-8 XML 1.0, with correct namespace resolution and balanced
elements. The parser is bounded and non-DOM. It supports character references,
predefined entities, CDATA and comments. It normalizes XML literal line endings;
numeric character references and OOXML _xHHHH_ string escapes are decoded once.
DTD/entity declarations and other processing instructions are rejected.
Namespaces and XML declaration/attribute syntax are validated within an
explicit ASCII markup-name subset. This is not a full OOXML/XSD validator.

The officeDocument root relationship identifies the workbook. Its relationships
identify the sheets, shared strings and styles. sheetName is mandatory and
matched exactly; no sheet1 or first-sheet fallback occurs. Sheet names, IDs,
visibility and part targets are reported, as is workbook date1904 (excel1900 or
excel1904). Any external relationship, encryption, macros, active content or
unsupported container is rejected. All relationship targets remain inside the
package; no URL is fetched.

Shared strings and inline rich text are supported, preserving spaces and text
run order. Phonetic annotations and rich-text appearance properties are excluded
from the logical cell string. Style indexes and number-format IDs/custom codes
are retained without guessing dates from display formatting. Numeric values
keep their original XML lexical text, including exponent, precision, signs and
leading zeroes; they never pass through JavaScript Number. Date serial 60 is
preserved, and no host time zone or date conversion is applied.

Each cell retains address, sourceType, logical type, raw value text, decoded value
and explicit style information, plus effective style zero when the source omits a
cell style and a style table is present. Styled rows/columns are unsupported,
so that default cannot hide row/column inheritance. Shared-string raw text remains its source index.
Boolean values have a Boolean decoded value and original 0/1 raw text. Explicit
date strings and Excel error cells are typed and retained, not certified as
business-valid dates/amounts. No formatted display value is generated.

Missing cells are null positional gaps. Explicit blank cells are typed blank
objects, and empty string/false/numeric zero remain distinct. Sparse row indexes,
blank rows, hidden rows and duplicate header-like strings are retained. The
decoder does not guess headers or rename captions, including "(1)" suffixes.
Output includes every observed row, including any export header or footer.
Worksheet dimension claims do not drive allocation.

Unsupported constructs fail explicitly: formulas (even with cached results),
merged cells, OOXML extensions, styled rows/columns, chartsheets/Strict OOXML,
non-ASCII OPC part paths and unsupported cell/rich-string structures. A valid
XLSX using any of these, or exceeding the documented limits, is not supported
by this initial version and must remain unresolved for later expansion.
Layout/view/column hiding and rich-text formatting are not reproduced; all
observed cells are read regardless of display visibility.

## Events, completion and future integration

The first workbook event reports metadata; page events contain arrays of
{rowNumber, hidden, cells}. Both have parseComplete=false and writeReady=false.
Only the final complete event after successful selected-sheet XML EOF has
parseComplete=true. It still has writeReady=false, sourceCoverageVerified=false
and rawFileSha256Verified=false. A late XML/type/limit failure or consumer
cancellation cannot emit that completion event. Unpublished staging must retain
this distinction. Page row objects keep true Excel addresses for diagnostics.

Safe errors contain a stable vistos_xlsx_* code and bounded structural location
(part, rowNumber/cellAddress or XML offset where available). Source cell text,
upstream exception messages and arbitrary source payloads are not copied into
errors. Pages are private source data and must not be logged or exposed without
authorization.

This is not yet a route or an adapter to the current decoded-row preflight.
Future staging must interpret the retained cell types under a trusted Vistos
schema, preserve numeric/date encodings, identify the actual global header and
footer, deduplicate across pages, verify source scope/PK/FK and bind the original
SHA-256 before any safe importer can publish. Replay currently starts from the
beginning; durable resumable staging is separate. KAI-21 remains open.

All fixtures and checks run in GitHub Actions with synthetic generated XLSX
archives, including actual deflate and data descriptors. Existing production
CCS behavior, other review branches and the pending KAI-33 R2 decision are
unchanged.

References consulted:
- https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
- https://learn.microsoft.com/en-us/office/open-xml/spreadsheet/how-to-retrieve-the-values-of-cells-in-a-spreadsheet
- https://learn.microsoft.com/en-us/office/open-xml/spreadsheet/working-with-the-shared-string-table

The synthetic CI suite also exercises an actual selected XML part of exactly
8,388,608 bytes and rejects a one-byte-larger part. This validates the declared
part boundary, not production throughput or a Workers memory benchmark.
