# Source Adapter Contract v1

## Common lifecycle

Every adapter implements the conceptual lifecycle:

```text
probe
  ↓
discoverObjects
  ↓
previewObject
  ↓
inferSchema
  ↓
snapshotObject
  ↓
validateSnapshot
  ↓
commitSnapshot
```

Refresh repeats discovery/snapshot into staging and performs schema-drift analysis before atomic replacement.

## Common capabilities

Adapters describe:

- adapter kind;
- accepted source locator type;
- whether source can expose multiple objects;
- whether credentials are needed;
- whether network access is possible;
- discovery support;
- refresh support;
- preview support;
- cancellation/progress support.

## Object tracking

Every logical object gets a `source_objects` row and its own dataset when imported.

Examples:

```text
workbook.xlsx
├── Sheet1
├── Sheet2
└── Stores

report.pdf
├── page-1-table-1
└── page-3-table-1

PostgreSQL
├── public.sales
├── public.stores
└── reporting.monthly_view
```

## Excel adapter

Formats: XLSX, XLS, XLSM, XLSB, ODS.

Use the pinned SheetJS CE 0.20.3 authoritative tarball distribution, not the stale public npm `xlsx` 0.18.5 package.

Responsibilities:

- enumerate all sheets;
- detect likely header row;
- support manual header-row override;
- handle leading blank/title rows;
- normalize duplicate/blank headers to safe physical names while preserving display text;
- expose formulas' cached/displayed results as data where available;
- never execute macros/VBA;
- infer types from a representative sample plus full validation during snapshot.

The first local workbook importer now discovers sheets, previews one selected sheet and streams its
cached cell values into a tabular snapshot. Workbook parsing currently loads the workbook in the
Electron main process; large-workbook worker isolation and memory profiling remain release work.

## Delimited text adapter

CSV/TSV:

- delimiter detection with explicit override;
- quote/escape handling through the streaming parser;
- UTF-8 validation and Windows-1252 fallback selection;
- header/no-header selection;
- one source object per file;
- streaming snapshot for large files.

The initial desktop import journey previews at most 100 rows, infers field types from that sample,
allows type correction, then streams the full file into an immutable raw snapshot and typed prepared
relation in a single DuckDB transaction. Invalid conversions or row-width mismatches roll back the
import. The absolute source path is saved only in local SQLite for later explicit relinking; portable
project metadata contains only the display name and import settings.

## JSON adapter

Supports JSON, JSONL and NDJSON.

Candidate discovery:

- root array → one dataset;
- top-level object containing multiple table-like arrays → multiple candidates;
- nested objects → flatten/keep JSON options;
- arrays inside rows → explode/keep JSON options.

The first local JSON importer discovers a root array or non-empty top-level arrays as separate
objects. JSONL/NDJSON records are read line-by-line. Nested objects and arrays are preserved as JSON
cell values for later preparation; they are not flattened in this iteration. A standard JSON document
is parsed in memory, so large-document worker isolation and memory profiling remain release work.

## Parquet adapter

Supports `.parquet` and `.pq`. DuckDB reads Parquet directly for bounded schema/row previews and
chunked import; the file is never converted to an intermediate CSV. Source column names and native
type descriptions are retained in portable object metadata. OB-DaVi maps native primitive types to
its field types and stores nested values as JSON so their structure survives the snapshot. Imports
remain validate-first and transactional in the destination project.

## Arrow adapter

Supports Arrow IPC and Feather (`.arrow`, `.ipc`, `.feather`) through Apache Arrow JS. Source names,
types and nested schema metadata are retained; nested values are stored as JSON. Previews expose at
most 100 rows. The current Apache Arrow file reader materializes the IPC file in memory; bounded
memory/large Feather worker support remains open. No remote extension installation is required.

## PDF adapter

Supports local text-based PDFs only. PDF.js extracts positioned text, groups it into row/table
candidates and scores alignment, row consistency, density, header plausibility and column type
consistency. Every importable candidate is previewed; low-confidence candidates are blocked, and
medium-confidence imports require an explicit confirmation after inspection. Image-only or scanned
documents receive the v1 no-OCR explanation. Extraction is capped at 100 MB, 500 pages and 50,000
text items per page; parsing currently runs in the Electron main process, so worker isolation and
large-file memory profiling remain open.

## SQLite adapter

Supports SQLite database files (`.sqlite`, `.sqlite3`, `.db`, `.db3`). Open the source with read-only
and query-only settings, discover user tables/views, preview at most 100 rows, and stream the chosen
object into the project snapshot. Identifiers are quoted and the source is never mutated. Binary
values are represented as base64 strings.

## DuckDB adapter

Supports `.duckdb`, `.ddb` and `.obdavi` files. Open the source using DuckDB's read-only access mode,
discover tables/views across schemas, bound previews and stream rows into the destination snapshot.
The adapter classifies a source as an OB-DaVi project only when its project table contains one
well-formed identity row and a supported format version; otherwise it remains a generic DuckDB
database. The source file is never migrated or modified.

## PostgreSQL adapter

Read-only user-initiated connection. Discover schemas/tables/views. Remote/LAN/localhost are allowed. Credentials remain local. Snapshot selected objects.

## MySQL/MariaDB adapter

Same rules as PostgreSQL. Discover databases/tables/views allowed by the supplied read-only account.

## SQL Server adapter

Same rules as PostgreSQL. Use the cross-platform pure-JS/default driver path where practical.

## Refresh and schema drift

Refresh must never destroy the current snapshot until the replacement is validated.

1. import to staging relation;
2. infer schema;
3. match source columns against stable field identity;
4. classify unchanged/added/removed/type-changed/ambiguous;
5. calculate dependent formulas/relationships/visuals affected;
6. require user mapping for ambiguous changes;
7. compile transformations and run validation against staging;
8. transactionally swap snapshot and update revision;
9. discard staging on cancellation/failure.

## No auto-refresh

v1 refresh is explicit. OB-DaVi does not poll or reconnect to source databases in the background.
