# `.obdavi` Project Format v1

An `.obdavi` file is a DuckDB database containing the full portable project snapshot and authoring model.

## Goals

- copy to another computer and open;
- dashboards continue to work with no source connection;
- no sidecar directory required;
- no embedded credentials;
- no absolute machine paths;
- explicit format version and SQL migrations.

## Source relinking

Portable project:

```text
source id
adapter kind
portable display name/hint
fingerprint
snapshot revision
```

Machine-local SQLite:

```text
(project id, source id) -> absolute file path
(project id, source id) -> local DB connection profile id
```

If a source cannot be found on another machine, the current project snapshot remains usable. The UI can offer `Relink source` or `Keep current snapshot`.

## Portable identity and local application state

The DuckDB project owns its UUID, display name, format version and portable project contents. A copy
of the file keeps the same identity. The desktop stores recent project paths and other
machine-specific preferences in `userData/obdavi-local.sqlite`; these paths are never written into
the `.obdavi` file and are not exposed by the renderer's recents API.

For imported file sources, the portable project stores source identity, display name, format/import
settings, raw snapshot values, typed prepared data and field metadata. The selected absolute file path
is stored in the local SQLite `source_relinks` table only. Deleting or moving the source file does not
remove or invalidate the committed snapshot.

When a recent path no longer exists, the desktop asks the user to locate the moved project and
checks that its UUID matches the recent item before switching the active project. Choosing a
different file leaves the current project open. Removing a recent item only removes the local
reference and does not delete the project file. Source-specific relinking is separate and becomes
available alongside the source profile/import workflows; the current project lifecycle only handles
moving or copying the project file itself.

## Autosave

Authoring changes are persisted transactionally to `.obdavi`. The project is not a giant unsaved React document.

The first project lifecycle implementation creates a DuckDB database at a temporary sibling path,
applies the numbered SQL migrations transactionally, writes the project UUID/name/format metadata,
closes the database, then publishes the completed file without replacing an existing path. Opening
requires an existing non-empty `.obdavi` file, validates its project metadata and migration history,
and applies only known missing migrations. Unsupported future formats, damaged files and migration
errors are rejected; a failed open leaves the previously active project connected. Existing
projects are never overwritten by Create.

## Save As

`Save As` copies/creates a new valid project with a new project identity unless the operation explicitly means moving the same project.
