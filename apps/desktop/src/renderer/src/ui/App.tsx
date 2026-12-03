import { useEffect, useState } from 'react';
import type { ProjectSession, RecentProject } from '@obdavi/contracts';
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

export function App() {
  const [session, setSession] = useState<ProjectSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recents, setRecents] = useState<RecentProject[]>([]);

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
          <section className="workspace-grid">
            <article className="canvas-placeholder">
              <p className="eyebrow">Dashboard canvas</p>
              <h2>No visualizations yet</h2>
              <p>Import a source, prepare datasets and drag fields into a visual.</p>
              <p>Project format v{session.project.formatVersion}</p>
              <code>{session.path}</code>
            </article>
            <aside className="fields-placeholder">
              <h3>Data</h3>
              <p>Datasets and stable field identities will appear here.</p>
              <h3>Visual</h3>
              <p>Choose chart type, axes, series, filters and formatting.</p>
            </aside>
          </section>
        )}
      </main>
    </div>
  );
}
