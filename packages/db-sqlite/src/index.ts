import type { ProjectMetadata, SourceAdapterKind } from '@obdavi/domain';
import type { ProjectRecentsStore, RecentProject, SourceRelinksStore } from '@obdavi/contracts';
import Database from 'better-sqlite3';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const LOCAL_SQLITE_SCHEMA_VERSION = 5;

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly path: string;
}

interface StoredMigration {
  readonly version: number;
  readonly name: string;
}

interface StoredRecentProject {
  readonly project_id: string;
  readonly display_name: string;
  readonly last_opened_at: string;
  readonly is_pinned: number;
}

export class SqliteLocalState implements ProjectRecentsStore, SourceRelinksStore {
  private database: Database.Database | null = null;

  constructor(
    private readonly databasePath: string,
    private readonly migrationsDirectory: string,
  ) {}

  async open(): Promise<void> {
    if (this.database) return;
    const databasePath = resolve(this.databasePath);
    await mkdir(dirname(databasePath), { recursive: true });
    const database = new Database(databasePath);
    this.database = database;
    try {
      database.pragma('foreign_keys = ON');
      database.pragma('journal_mode = WAL');
      await this.applyMigrations(database);
      database
        .prepare(
          `INSERT OR IGNORE INTO app_settings (id, updated_at)
           VALUES (1, ?)`,
        )
        .run(new Date().toISOString());
      const integrity = database.pragma('quick_check', { simple: true });
      if (integrity !== 'ok')
        throw new Error('Local application data failed its SQLite integrity check.');
    } catch (error) {
      database.close();
      this.database = null;
      throw error;
    }
  }

  async close(): Promise<void> {
    const database = this.database;
    this.database = null;
    database?.close();
  }

  async record(project: ProjectMetadata, filePath: string): Promise<void> {
    const database = this.requireDatabase();
    const normalizedPath = resolve(filePath);
    const openedAt = new Date().toISOString();
    database
      .transaction(() => {
        database
          .prepare('DELETE FROM recent_projects WHERE path = ? AND project_id <> ?')
          .run(normalizedPath, project.id);
        database
          .prepare(
            `INSERT INTO recent_projects (project_id, path, display_name, last_opened_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(project_id) DO UPDATE SET
               path = excluded.path,
               display_name = excluded.display_name,
               last_opened_at = excluded.last_opened_at`,
          )
          .run(project.id, normalizedPath, project.name, openedAt);
      })
      .immediate();
  }

  async list(): Promise<RecentProject[]> {
    const database = this.requireDatabase();
    const settings = database
      .prepare('SELECT recent_project_limit FROM app_settings WHERE id = 1')
      .get() as { recent_project_limit: number } | undefined;
    const limit = Math.max(1, Math.min(100, settings?.recent_project_limit ?? 12));
    const rows = database
      .prepare(
        `SELECT project_id, display_name, last_opened_at, is_pinned
         FROM recent_projects
         ORDER BY is_pinned DESC, last_opened_at DESC
         LIMIT ?`,
      )
      .all(limit) as StoredRecentProject[];
    return rows.map((row) => ({
      projectId: row.project_id,
      displayName: row.display_name,
      lastOpenedAt: row.last_opened_at,
      isPinned: row.is_pinned === 1,
    }));
  }

  async findPath(projectId: string): Promise<string | null> {
    const row = this.requireDatabase()
      .prepare('SELECT path FROM recent_projects WHERE project_id = ?')
      .get(projectId) as { path: string } | undefined;
    return row?.path ?? null;
  }

  async remove(projectId: string): Promise<void> {
    this.requireDatabase()
      .prepare('DELETE FROM recent_projects WHERE project_id = ?')
      .run(projectId);
  }

  async recordSourceRelink(
    projectId: string,
    sourceId: string,
    adapterKind: SourceAdapterKind,
    localLocator: string,
  ): Promise<void> {
    this.requireDatabase()
      .prepare(
        `INSERT INTO source_relinks (project_id, source_id, adapter_kind, local_locator_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, source_id) DO UPDATE SET
           adapter_kind = excluded.adapter_kind,
           local_locator_json = excluded.local_locator_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        projectId,
        sourceId,
        adapterKind,
        JSON.stringify({ path: resolve(localLocator) }),
        new Date().toISOString(),
      );
  }

  private async applyMigrations(database: Database.Database): Promise<void> {
    database.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;`,
    );
    const migrations = await this.loadMigrations();
    const applied = database
      .prepare('SELECT version, name FROM schema_migrations ORDER BY version')
      .all() as StoredMigration[];
    const latestAvailable = migrations.at(-1)?.version ?? 0;
    const latestApplied = applied.at(-1)?.version ?? 0;
    const migrationByVersion = new Map(
      migrations.map((migration) => [migration.version, migration]),
    );

    if (latestApplied > latestAvailable)
      throw new Error(`Local app data uses a newer SQLite schema (${latestApplied}).`);
    for (const item of applied) {
      const migration = migrationByVersion.get(item.version);
      if (!migration || migration.name !== item.name)
        throw new Error(
          `Local SQLite migration history is incompatible at version ${item.version}.`,
        );
    }
    for (let version = 1; version <= latestApplied; version += 1) {
      if (!applied.some((item) => item.version === version))
        throw new Error(`Local SQLite migration history is incomplete at version ${version}.`);
    }

    for (const migration of migrations) {
      if (migration.version <= latestApplied) continue;
      const sql = await readFile(migration.path, 'utf8');
      const apply = database.transaction(() => {
        database.exec(sql);
        database
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      });
      try {
        apply.immediate();
      } catch (error) {
        throw new Error(`Could not apply local SQLite migration ${migration.version}.`, {
          cause: error,
        });
      }
    }
  }

  private async loadMigrations(): Promise<Migration[]> {
    const entries = await readdir(this.migrationsDirectory, { withFileTypes: true });
    const migrations: Migration[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^\d{3}_[a-z0-9_-]+\.sql$/iu.test(entry.name)) continue;
      const match = /^(\d{3})_(.+)\.sql$/u.exec(entry.name);
      if (!match) continue;
      migrations.push({
        version: Number(match[1]),
        name: match[2] ?? entry.name,
        path: join(this.migrationsDirectory, entry.name),
      });
    }
    migrations.sort((left, right) => left.version - right.version);
    if (migrations.length === 0) throw new Error('No local SQLite migrations are available.');
    for (let index = 0; index < migrations.length; index += 1) {
      if (migrations[index]?.version !== index + 1)
        throw new Error(`Local SQLite migration sequence has a gap at version ${index + 1}.`);
    }
    return migrations;
  }

  private requireDatabase(): Database.Database {
    if (!this.database) throw new Error('Local application data is not open.');
    return this.database;
  }
}
