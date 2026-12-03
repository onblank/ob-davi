# OB-DaVi — Development Roadmap

**Baseline:** `f4ace79` on `dev`. **Next:** integrate the open sequence #23 (1.2) → #24 (1.3) →
#25 (2.1) → #26 (2.2a) → #27 (2.2b) → #28 (2.2c) → #29 (2.2d). Text PDF imports are implemented
on `feature/pdf-text-import`, stacked on the preceding import PRs until the sequence reaches `dev`.

## Objective

Turn local data into reproducible analysis and dashboards. A user can create a portable
`.obdavi` DuckDB project, import data, prepare and query it, build a dashboard and export it.
Projects work offline once imported. Explicit read-only database import or refresh may use the
network. The [v1 scope](docs/V1_SCOPE.md) defines the supported product capabilities.

## How to maintain this roadmap

- `[x]` requires evidence for the named outcome on `dev`. A registered adapter, placeholder
  screen or SQL file alone does not close a user journey. Close a phase after its iterations and exit
  criterion pass.
- Take the first ready iteration unless the owner changes priority. In the same PR, record the
  acceptance evidence and PR/commit, then update **Next**. Follow [AGENTS.md](AGENTS.md) for
  integration and promotion.

| Phase | Outcome                               | Status                                            |
| ----- | ------------------------------------- | ------------------------------------------------- |
| 1     | Portable project lifecycle            | Scaffold verified, project migration journey open |
| 2     | Import, preview and refresh           | Adapter contracts and registry present            |
| 3     | Preparation and analysis              | Domain/query foundations present                  |
| 4     | Visual analysis and dashboards        | Open                                              |
| 5     | Export, resilience and native release | Release workflow present, product acceptance open |

## [ ] Phase 1 — Portable project lifecycle

- [x] **1.1 — Toolchain and boundaries.** Establish the desktop shell, workspace packages,
      SQLite settings migration, adapter registry and build checks. The
      [scaffold validation](SCAFFOLD_VALIDATION.md) records the first full repository check.
- [ ] **1.2 — Project creation, open and migrations.** Implement create/open/save/reopen against
      the [project format](docs/PROJECT_FORMAT.md). Exercise actual DuckDB migrations on fresh and
      existing projects, fail safely on incompatible or damaged files and verify an interrupted write
      leaves the last valid project usable. The desktop now creates a real DuckDB-backed `.obdavi`
      file, applies versioned migrations, writes portable project identity metadata and reopens the
      same project through the native file dialog. Creation uses a staging file and will not replace
      existing data; open validates metadata before migrations and keeps the current project active
      on failure. Six real-DuckDB tests cover fresh creation/reopen, migration from an older schema,
      damaged files, path collisions, future format rejection and transactional migration rollback.
      Type checks and the Electron desktop build pass; keep this item open until the PR is integrated
      and validated on `dev`.
- [ ] **1.3 — Local settings and relocation.** Implemented on `feature/local-project-recent-relocation`;
      keep open until integrated and validated on `dev`. Machine-local SQLite now owns recent project
      paths, copied projects retain their portable UUID, and a missing recent path prompts the user
      to locate the moved `.obdavi` file; its UUID is checked before switching the active project.
      Recent removal never deletes the project. Local schema upgrades and per-profile recents are
      covered by tests. The renderer receives no local path from the recents API. Source connection
      relinking remains for 2.3/2.4, after source profiles and imported snapshots exist; no source
      relink UI is claimed by this iteration. Stacked PR: #24.

**Exit:** an actual project opens after restart, relocation and supported upgrades, with its
contents intact when sources are unavailable.

## [ ] Phase 2 — Source acquisition and snapshot refresh

- [ ] **2.1 — First import journey.** Start with CSV/TSV. Discover, preview and infer fields, allow
      type correction, and commit an immutable snapshot. Implemented on `feature/csv-import-snapshot`;
      keep open until integrated and validated on `dev`. The desktop now lets the user choose CSV/TSV,
      detect or override the delimiter, choose whether the first row contains headers and confirm
      UTF-8 or Windows-1252 text. The preview is capped at 100 rows, suggests field types and allows
      correction. The full file streams into a raw string table and a typed prepared table in one
      DuckDB transaction; failed casts, malformed row widths or user cancellation roll back the entire
      import. Cancellation now aborts the streaming pipeline and rolls back the DuckDB transaction.
      The local SQLite profile stores the absolute source path for future explicit relinking; it never
      enters the `.obdavi` file. Tests import a real CSV, remove the original, reopen the portable
      project and read its saved values. Parser tests cover delimiter/header handling, inferred types
      and Windows-1252 fallback. A DuckDB integration test cancels during row streaming and verifies
      that both raw tables and dataset metadata are rolled back. PR #25 is stacked on #24.
- [ ] **2.2 — Remaining file adapters.** Deliver the documented local file formats as verified
      import journeys. The adapters share multi-object discovery, bounded previews, immutable
      snapshots and local-only source relinking.
- [ ] **2.2a — Workbook and JSON imports.** Implemented on `feature/excel-json-import`; keep open
      until integrated and validated on `dev`. The desktop now discovers workbook sheets and JSON
      table candidates, previews a selected object, infers/corrects field types and imports it as a
      portable snapshot. Cached spreadsheet values are used without executing formulas or macros.
      JSONL/NDJSON streams line-by-line; nested values remain JSON for the preparation iteration.
      Excel workbooks and regular JSON documents are parsed in memory; worker isolation and large-file
      memory profiling remain open. Stacked PR: #26 on #25.
- [ ] **2.2b — Columnar file imports.** Implemented on `feature/parquet-arrow-import`; keep open
      until integrated and validated on `dev`. Parquet reads through DuckDB with a bounded preview
      and chunked import. Arrow IPC/Feather retains source schema metadata and nested values, with a
      bounded preview, but the current Arrow JS file reader materializes the source in memory; large
      Feather worker/memory coverage remains open. PR #27 is stacked on #26.
- [ ] **2.2c — Local database file imports.** Implemented on `feature/local-db-file-imports`; keep
      open until integrated and validated on `dev`. SQLite opens read-only/query-only and DuckDB uses
      read-only access mode; both discover tables/views, preview up to 100 rows and snapshot selected
      objects. DuckDB files are identified as OB-DaVi projects only after project identity and format
      version validation. Stacked PR: #28 on #27.
- [ ] **2.2d — Text PDF imports.** Implemented on `feature/pdf-text-import`; keep open until
      integrated and validated on `dev`. PDF.js extracts positioned text, forms conservative table
      candidates and scores alignment, row consistency, density, header plausibility and type
      consistency. Every candidate is previewed; low confidence is blocked, medium confidence needs
      explicit review confirmation, and scan-only input receives the no-OCR message. Inputs are
      capped at 100 MB / 500 pages; worker isolation and large-file memory profiling remain open.
      Stacked PR: #29 on #28.
- [ ] **2.3 — Explicit database imports.** Verify PostgreSQL, MySQL/MariaDB and SQL Server with
      read-only access, correctly scoped discovery and secure machine-local profiles. Exercise revoked
      credentials, connection failure and cancellation under [the privacy rules](docs/NETWORK_AND_PRIVACY.md).
- [ ] **2.4 — Atomic refresh and schema drift.** Stage replacements and present compatible and
      incompatible changes for review. Preserve the original snapshot on error or cancellation and
      verify stable field IDs and dependencies after an accepted refresh.

**Exit:** every documented adapter has real fixture or database evidence for its supported scope,
and a failed refresh keeps the last accepted snapshot usable.

## [ ] Phase 3 — Preparation and query engine

- [ ] **3.1 — Non-destructive preparation.** Persist and replay the transformations in
      [the preparation spec](docs/DATA_PREPARATION.md). Verify edits, previews, invalid steps and
      cancellation while preserving imported raw data.
- [ ] **3.2 — Relationships, calculated columns and measures.** Validate relationship cardinality,
      formula types and aggregations on known datasets. Exercise invalid/cyclic references, field
      changes and multiple grain scenarios using the documented formula and data-model constraints.
- [ ] **3.3 — Filters and pivots.** Verify typed filtering, aggregation, totals and pivot queries
      against fixed expected results. Use bounded preview execution and keep long-running jobs
      cancellable from the desktop.

**Exit:** reopening a project reproduces its prepared data and known analytical results.

## [ ] Phase 4 — Interactive dashboards

- [ ] **4.1 — Visuals and chart catalog.** Build chart authoring on the analytical query
      interfaces. Cover the [v1 visualization catalog](docs/VISUALIZATIONS.md), including pivot-based
      charts and invalid field assignments.
- [ ] **4.2 — Dashboard authoring.** Build multiple editable canvas dashboards with persisted
      layout, visual configuration, filters and slicers. Verify reopening and editing without losing
      configuration.
- [ ] **4.3 — Cross-filtering.** Verify selections propagate along supported relationships, can
      be cleared and produce deterministic results when filters overlap or a source is refreshed.

**Exit:** a user can build, reopen and interact with a dashboard based on imported datasets and
trusted query results.

## [ ] Phase 5 — Export and native release

- [ ] **5.1 — Exports.** Verify PDF/PNG/SVG and CSV/XLSX where appropriate against
      [the export spec](docs/EXPORTS.md). Compare output with the selected data and filter state and
      verify failed/cancelled exports preserve the project.
- [ ] **5.2 — Desktop resilience and native acceptance.** Verify representative large data,
      cancellation, offline reopening and project/credential privacy. Exercise fresh install and
      upgrade on Windows, macOS and Linux with real project/import/export journeys.
- [ ] **5.3 — Publish v1.** Rehearse the [release workflow](docs/RELEASING.md), verify downloadable
      installers and checksums, document platform trust/signing status and record owner approval.

**Exit:** validated artifacts install and run the v1 journey on all supported platforms.

Adapter implementation can proceed in parallel after the first import contract is proven. Chart
and dashboard acceptance depends on the analytical queries. Full release acceptance depends on all
required capabilities in the v1 scope.
