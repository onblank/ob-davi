import { useEffect, useState } from 'react';
import type {
  DelimitedTextPreview,
  ImportedDataset,
  ProjectSession,
  RecentProject,
  TabularFilePreview,
} from '@obdavi/contracts';
import type { FieldDataType } from '@obdavi/domain';
import obDaviLogo from '../../assets/brand/ob-davi-logo.svg';
import poweredBy from '../../assets/brand/powered-by-onblank.svg';

const sources = [
  'Excel',
  'CSV / TSV',
  'JSON',
  'Parquet',
  'Arrow',
  'PDF',
  'SQLite',
  'DuckDB',
  'PostgreSQL',
  'MySQL',
  'SQL Server',
];

const importTypes: readonly FieldDataType[] = [
  'string',
  'integer',
  'decimal',
  'boolean',
  'date',
  'time',
  'datetime',
  'duration',
  'json',
];

function getPdfConfidence(preview: TabularFilePreview | null) {
  if (!preview) return null;
  const metadata = preview.object.metadata;
  const level = metadata?.confidenceLevel;
  const score = metadata?.confidence;
  if (
    preview.adapterKind !== 'pdf' ||
    (level !== 'high' && level !== 'medium') ||
    typeof score !== 'number'
  )
    return null;
  return { level, score } as const;
}

export function App() {
  const [session, setSession] = useState<ProjectSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recents, setRecents] = useState<RecentProject[]>([]);
  const [datasets, setDatasets] = useState<ImportedDataset[]>([]);
  const [pendingImport, setPendingImport] = useState<{
    importId: string;
    preview: DelimitedTextPreview;
  } | null>(null);
  const [fieldTypes, setFieldTypes] = useState<Record<string, FieldDataType>>({});
  const [pendingTabularImport, setPendingTabularImport] = useState<{
    importId: string;
    fileName: string;
    objects: readonly import('@obdavi/contracts').SourceObjectDescriptor[];
    selectedExternalKey: string;
    preview: TabularFilePreview | null;
  } | null>(null);
  const [tabularFieldTypes, setTabularFieldTypes] = useState<Record<string, FieldDataType>>({});
  const [mediumConfidenceConfirmed, setMediumConfidenceConfirmed] = useState(false);

  async function refreshRecents() {
    try {
      setRecents(await window.obDavi.getRecentProjects());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load recent projects.');
    }
  }

  useEffect(() => {
    void refreshRecents();
  }, []);

  function acceptSession(result: ProjectSession | null) {
    if (!result) return;
    setSession(result);
    setWarning(result.recentWarning);
    void refreshRecents();
    void refreshDatasets();
  }

  async function refreshDatasets() {
    try {
      setDatasets(await window.obDavi.listImportedDatasets());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load imported datasets.');
    }
  }

  async function createProject() {
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      const result = await window.obDavi.createProject();
      acceptSession(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not create the project.');
    } finally {
      setBusy(false);
    }
  }

  async function openProject() {
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      const result = await window.obDavi.openProject();
      acceptSession(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not open the project.');
    } finally {
      setBusy(false);
    }
  }

  async function openRecent(projectId: string) {
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      acceptSession(await window.obDavi.openRecentProject(projectId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not open the recent project.');
    } finally {
      setBusy(false);
    }
  }

  async function removeRecent(projectId: string) {
    setError(null);
    try {
      await window.obDavi.removeRecentProject(projectId);
      await refreshRecents();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not remove the recent item.');
    }
  }

  async function beginDelimitedImport() {
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      const result = await window.obDavi.beginDelimitedImport();
      if (result) {
        setPendingImport(result);
        setFieldTypes(
          Object.fromEntries(
            result.preview.columns.map((column) => [column.physicalName, column.inferredType]),
          ),
        );
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not preview the selected file.');
    } finally {
      setBusy(false);
    }
  }

  async function updateDelimitedPreview(
    delimiter: DelimitedTextPreview['delimiter'],
    hasHeader: boolean,
    encoding: DelimitedTextPreview['encoding'],
  ) {
    if (!pendingImport) return;
    setError(null);
    setBusy(true);
    try {
      const updated = await window.obDavi.updateDelimitedPreview(
        pendingImport.importId,
        delimiter,
        hasHeader,
        encoding,
      );
      setPendingImport(updated);
      setFieldTypes(
        Object.fromEntries(
          updated.preview.columns.map((column) => [column.physicalName, column.inferredType]),
        ),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update the import preview.');
    } finally {
      setBusy(false);
    }
  }

  async function commitDelimitedImport() {
    if (!pendingImport) return;
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      const result = await window.obDavi.commitDelimitedImport(pendingImport.importId, fieldTypes);
      setPendingImport(null);
      setWarning(result.relinkWarning);
      await refreshDatasets();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not import the selected dataset.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelDelimitedImport() {
    if (!pendingImport) return;
    try {
      await window.obDavi.cancelDelimitedImport(pendingImport.importId);
      setPendingImport(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not cancel this import preview.');
    }
  }

  async function beginTabularImport() {
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      const result = await window.obDavi.beginTabularImport();
      if (!result) return;
      const firstObject = result.objects[0];
      if (!firstObject) throw new Error('No importable object was found in this file.');
      setMediumConfidenceConfirmed(false);
      setPendingTabularImport({
        ...result,
        selectedExternalKey: firstObject.externalKey,
        preview: null,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not inspect the selected file.');
    } finally {
      setBusy(false);
    }
  }

  async function previewTabularObject(hasHeader?: boolean) {
    if (!pendingTabularImport) return;
    setError(null);
    setBusy(true);
    try {
      const preview = await window.obDavi.previewTabularObject(
        pendingTabularImport.importId,
        pendingTabularImport.selectedExternalKey,
        hasHeader,
      );
      setPendingTabularImport((current) => (current ? { ...current, preview } : current));
      setMediumConfidenceConfirmed(false);
      setTabularFieldTypes(
        Object.fromEntries(
          preview.columns.map((column) => [column.physicalName, column.inferredType]),
        ),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not preview this file object.');
    } finally {
      setBusy(false);
    }
  }

  async function commitTabularImport() {
    if (!pendingTabularImport) return;
    setError(null);
    setWarning(null);
    setBusy(true);
    try {
      const result = await window.obDavi.commitTabularImport(
        pendingTabularImport.importId,
        tabularFieldTypes,
        mediumConfidenceConfirmed,
      );
      setPendingTabularImport(null);
      setMediumConfidenceConfirmed(false);
      setWarning(result.relinkWarning);
      await refreshDatasets();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not import the selected object.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelTabularImport() {
    if (!pendingTabularImport) return;
    try {
      await window.obDavi.cancelTabularImport(pendingTabularImport.importId);
      setPendingTabularImport(null);
      setMediumConfidenceConfirmed(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not cancel this import.');
    }
  }

  const pdfConfidence = getPdfConfidence(pendingTabularImport?.preview ?? null);
  const needsMediumConfidenceConfirmation = pdfConfidence?.level === 'medium';

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-box">
          <img src={obDaviLogo} alt="OB-DaVi" />
        </div>
        <nav>
          {[
            'Home',
            'Data',
            'Model',
            'Prepare',
            'Pivots',
            'Visuals',
            'Dashboards',
            'Export',
            'Settings',
          ].map((item, i) => (
            <button className={i === 0 ? 'nav-item active' : 'nav-item'} key={item}>
              {item}
            </button>
          ))}
        </nav>
        <div className="powered">
          <img src={poweredBy} alt="Powered by onBlank" />
        </div>
      </aside>

      <main>
        <header className="topbar">
          <div>
            <p className="eyebrow">Local-first data workspace</p>
            <h1>{session ? session.project.name : 'Welcome to OB-DaVi'}</h1>
          </div>
          <div className="topbar-actions">
            {session && (
              <>
                <button className="secondary" onClick={openProject} disabled={busy}>
                  Open project
                </button>
                <button className="primary" onClick={createProject} disabled={busy}>
                  New project
                </button>
              </>
            )}
            <span className="offline-pill">Local project</span>
          </div>
        </header>

        {error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        {warning && (
          <p className="warning-banner" role="status">
            {warning}
          </p>
        )}

        {!session ? (
          <section className="welcome-grid">
            <article className="hero-card">
              <h2>Build dashboards from your own data.</h2>
              <p>
                Import files or connect to a database, snapshot the data into a portable .obdavi
                project, prepare it, relate it and visualize it.
              </p>
              <div className="actions">
                <button className="primary" onClick={createProject} disabled={busy}>
                  Create project
                </button>
                <button className="secondary" onClick={openProject} disabled={busy}>
                  Open .obdavi
                </button>
              </div>
            </article>
            <article className="source-card">
              <h3>v1 data sources</h3>
              <div className="source-grid">
                {sources.map((source) => (
                  <span key={source}>{source}</span>
                ))}
              </div>
              <p className="hint">
                Database connections are explicit import/refresh sources. Current snapshots stay
                usable offline.
              </p>
            </article>
            {recents.length > 0 && (
              <article className="recent-card">
                <div className="recent-heading">
                  <div>
                    <p className="eyebrow">On this device</p>
                    <h3>Recent projects</h3>
                  </div>
                </div>
                <ul className="recent-list">
                  {recents.map((recent) => (
                    <li key={recent.projectId}>
                      <button
                        className="recent-open"
                        onClick={() => void openRecent(recent.projectId)}
                        disabled={busy}
                      >
                        <strong>{recent.displayName}</strong>
                        <span>Opened {new Date(recent.lastOpenedAt).toLocaleString()}</span>
                      </button>
                      <button
                        className="recent-remove"
                        onClick={() => void removeRecent(recent.projectId)}
                        disabled={busy}
                        aria-label={`Remove ${recent.displayName} from recents`}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="hint">
                  If a project was moved, choose its new file location. Removing it here never
                  deletes the project file.
                </p>
              </article>
            )}
          </section>
        ) : (
          <>
            <section className="import-panel">
              <div className="import-panel-heading">
                <div>
                  <p className="eyebrow">Source acquisition</p>
                  <h2>Imported datasets</h2>
                </div>
                <div className="actions">
                  <button className="primary" onClick={beginDelimitedImport} disabled={busy}>
                    Import CSV / TSV
                  </button>
                  <button className="secondary" onClick={beginTabularImport} disabled={busy}>
                    Import file
                  </button>
                </div>
              </div>
              {pendingImport && (
                <div className="import-preview">
                  <div className="import-options">
                    <label>
                      Delimiter
                      <select
                        value={pendingImport.preview.delimiter}
                        onChange={(event) =>
                          void updateDelimitedPreview(
                            event.target.value as DelimitedTextPreview['delimiter'],
                            pendingImport.preview.hasHeader,
                            pendingImport.preview.encoding,
                          )
                        }
                        disabled={busy}
                      >
                        <option value=",">Comma</option>
                        <option value=";">Semicolon</option>
                        <option value="\t">Tab</option>
                        <option value="|">Pipe</option>
                      </select>
                    </label>
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={pendingImport.preview.hasHeader}
                        onChange={(event) =>
                          void updateDelimitedPreview(
                            pendingImport.preview.delimiter,
                            event.target.checked,
                            pendingImport.preview.encoding,
                          )
                        }
                        disabled={busy}
                      />
                      First row contains headers
                    </label>
                    <label>
                      Encoding
                      <select
                        value={pendingImport.preview.encoding}
                        onChange={(event) =>
                          void updateDelimitedPreview(
                            pendingImport.preview.delimiter,
                            pendingImport.preview.hasHeader,
                            event.target.value as DelimitedTextPreview['encoding'],
                          )
                        }
                        disabled={busy}
                      >
                        <option value="utf-8">UTF-8</option>
                        <option value="windows-1252">Windows-1252</option>
                      </select>
                    </label>
                    <span className="file-name">{pendingImport.preview.displayName}</span>
                  </div>
                  <div className="preview-table-wrap">
                    <table className="preview-table">
                      <thead>
                        <tr>
                          {pendingImport.preview.columns.map((column) => (
                            <th key={column.physicalName}>{column.displayName}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {pendingImport.preview.rows.slice(0, 10).map((row, rowIndex) => (
                          <tr key={rowIndex}>
                            {pendingImport.preview.columns.map((column, columnIndex) => (
                              <td key={column.physicalName}>{row[columnIndex] ?? '—'}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="field-type-list">
                    {pendingImport.preview.columns.map((column) => (
                      <label className="field-type-row" key={column.physicalName}>
                        <span>
                          <strong>{column.displayName}</strong>
                          <small>
                            Suggested {column.inferredType} · {Math.round(column.confidence * 100)}%
                            confidence
                          </small>
                        </span>
                        <select
                          value={fieldTypes[column.physicalName] ?? column.inferredType}
                          onChange={(event) =>
                            setFieldTypes((current) => ({
                              ...current,
                              [column.physicalName]: event.target.value as FieldDataType,
                            }))
                          }
                          disabled={busy}
                        >
                          {importTypes.map((type) => (
                            <option value={type} key={type}>
                              {type}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                  <div className="actions">
                    <button className="primary" onClick={commitDelimitedImport} disabled={busy}>
                      {busy ? 'Importing…' : 'Import snapshot'}
                    </button>
                    <button className="secondary" onClick={cancelDelimitedImport}>
                      {busy ? 'Cancel import' : 'Cancel'}
                    </button>
                  </div>
                  <p className="hint">
                    The original data is copied into this project. This preview is limited to 100
                    rows; the full file is streamed during import.
                  </p>
                  {pendingImport.preview.encodingFallback && (
                    <p className="warning-banner" role="status">
                      This file is not valid UTF-8. Windows-1252 was selected; confirm that the text
                      looks correct before importing.
                    </p>
                  )}
                </div>
              )}
              {pendingTabularImport && (
                <div className="import-preview">
                  <div className="import-options">
                    <label>
                      Source object
                      <select
                        value={pendingTabularImport.selectedExternalKey}
                        onChange={(event) =>
                          setPendingTabularImport((current) =>
                            current
                              ? {
                                  ...current,
                                  selectedExternalKey: event.target.value,
                                  preview: null,
                                }
                              : current,
                          )
                        }
                        onClick={() => setMediumConfidenceConfirmed(false)}
                        disabled={busy}
                      >
                        {pendingTabularImport.objects.map((object) => (
                          <option value={object.externalKey} key={object.externalKey}>
                            {object.displayName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="file-name">{pendingTabularImport.fileName}</span>
                    <button
                      className="secondary"
                      onClick={() => void previewTabularObject()}
                      disabled={busy}
                    >
                      Preview object
                    </button>
                    {pendingTabularImport.preview?.adapterKind === 'excel' && (
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={pendingTabularImport.preview.hasHeader ?? true}
                          onChange={(event) => void previewTabularObject(event.target.checked)}
                          disabled={busy}
                        />
                        First row contains headers
                      </label>
                    )}
                  </div>
                  {pendingTabularImport.preview && (
                    <>
                      {pdfConfidence?.level === 'high' && (
                        <p className="hint" role="status">
                          High-confidence text table ({Math.round(pdfConfidence.score * 100)}%).
                          Preview the values before importing.
                        </p>
                      )}
                      {needsMediumConfidenceConfirmation && (
                        <div className="warning-banner" role="status">
                          <p>
                            Medium-confidence PDF extraction (
                            {Math.round(pdfConfidence.score * 100)}%). Review the table carefully
                            before importing.
                          </p>
                          <label className="checkbox-label">
                            <input
                              type="checkbox"
                              checked={mediumConfidenceConfirmed}
                              onChange={(event) =>
                                setMediumConfidenceConfirmed(event.target.checked)
                              }
                              disabled={busy}
                            />
                            I reviewed this extracted table and confirm it is correct.
                          </label>
                        </div>
                      )}
                      <div className="preview-table-wrap">
                        <table className="preview-table">
                          <thead>
                            <tr>
                              {pendingTabularImport.preview.columns.map((column) => (
                                <th key={column.physicalName}>{column.displayName}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {pendingTabularImport.preview.rows.slice(0, 10).map((row, rowIndex) => (
                              <tr key={rowIndex}>
                                {pendingTabularImport.preview?.columns.map(
                                  (column, columnIndex) => (
                                    <td key={column.physicalName}>{row[columnIndex] ?? '—'}</td>
                                  ),
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className="field-type-list">
                        {pendingTabularImport.preview.columns.map((column) => (
                          <label className="field-type-row" key={column.physicalName}>
                            <span>
                              <strong>{column.displayName}</strong>
                              <small>
                                Suggested {column.inferredType} ·{' '}
                                {Math.round(column.confidence * 100)}% confidence
                              </small>
                            </span>
                            <select
                              value={tabularFieldTypes[column.physicalName] ?? column.inferredType}
                              onChange={(event) =>
                                setTabularFieldTypes((current) => ({
                                  ...current,
                                  [column.physicalName]: event.target.value as FieldDataType,
                                }))
                              }
                              disabled={busy}
                            >
                              {importTypes.map((type) => (
                                <option value={type} key={type}>
                                  {type}
                                </option>
                              ))}
                            </select>
                          </label>
                        ))}
                      </div>
                      <div className="actions">
                        <button
                          className="primary"
                          onClick={commitTabularImport}
                          disabled={
                            busy ||
                            (needsMediumConfidenceConfirmation && !mediumConfidenceConfirmed)
                          }
                        >
                          {busy ? 'Importing…' : 'Import snapshot'}
                        </button>
                        <button className="secondary" onClick={cancelTabularImport}>
                          {busy ? 'Cancel import' : 'Cancel'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              {datasets.length > 0 ? (
                <div className="dataset-list">
                  {datasets.map((dataset) => (
                    <article className="dataset-card" key={dataset.datasetId}>
                      <div className="dataset-heading">
                        <h3>{dataset.name}</h3>
                        <span>{dataset.rowCount.toLocaleString()} rows</span>
                      </div>
                      <p>
                        {dataset.fields
                          .map((field) => `${field.displayName} · ${field.dataType}`)
                          .join('  /  ')}
                      </p>
                    </article>
                  ))}
                </div>
              ) : (
                !pendingImport && (
                  <p className="hint">No data has been imported into this project yet.</p>
                )
              )}
            </section>
            <section className="workspace-grid">
              <article className="canvas-placeholder">
                <p className="eyebrow">Dashboard canvas</p>
                <h2>No visualizations yet</h2>
                <p>Prepare datasets and drag fields into a visual.</p>
                <p>Project format v{session.project.formatVersion}</p>
                <code>{session.path}</code>
              </article>
              <aside className="fields-placeholder">
                <h3>Data</h3>
                <p>{datasets.length} imported dataset(s)</p>
                <h3>Visual</h3>
                <p>Choose chart type, axes, series, filters and formatting.</p>
              </aside>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
