import type { ProjectStore } from '@obdavi/contracts';
import { normalizeProjectName, type ProjectMetadata } from '@obdavi/domain';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { randomUUID } from 'node:crypto';
import { link, readdir, realpath, rm, stat, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

export const OBDAVI_PROJECT_FORMAT_VERSION = 1;

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly path: string;
}

export class DuckDbProjectStore implements ProjectStore {
  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private activePath: string | null = null;

  constructor(private readonly migrationsDirectory: string) {}

  async create(filePath: string, name: string): Promise<ProjectMetadata> {
    const normalizedPath = resolve(filePath);
    this.assertProjectExtension(normalizedPath);
    const projectName = normalizeProjectName(name);

    const stagingPath = join(
      dirname(normalizedPath),
      `.${basename(normalizedPath, extname(normalizedPath))}.${randomUUID()}.tmp.obdavi`,
    );
    let createdStagingFile = false;
    let publishedTarget = false;
    const candidate = new DuckDbProjectStore(this.migrationsDirectory);
    try {
      createdStagingFile = true;
      await candidate.openDatabase(stagingPath);
      await candidate.bootstrapMigrationLedger();
      await candidate.migrateActiveProject();

      const now = new Date().toISOString();
      const id = randomUUID();
      await candidate.requireConnection().run(
        `INSERT INTO obdavi_meta.project (id, name, description, format_version, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?)`,
        [id, projectName, OBDAVI_PROJECT_FORMAT_VERSION, now, now],
      );
      await candidate.readAndValidateMetadata();

      await candidate.close();
      await link(stagingPath, normalizedPath);
      publishedTarget = true;
      await rm(stagingPath, { force: true });
      createdStagingFile = false;
      await rm(`${stagingPath}.wal`, { force: true });
      await candidate.openDatabase(normalizedPath);
      const publishedMetadata = await candidate.readAndValidateMetadata();
      await this.close();
      this.adopt(candidate);
      return publishedMetadata;
    } catch (error) {
      await candidate.close();
      if (createdStagingFile) {
        await rm(stagingPath, { force: true }).catch(() => undefined);
        await rm(`${stagingPath}.wal`, { force: true }).catch(() => undefined);
      }
      if (publishedTarget) {
        await rm(normalizedPath, { force: true }).catch(() => undefined);
        await rm(`${normalizedPath}.wal`, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  async open(filePath: string, expectedProjectId?: string): Promise<ProjectMetadata> {
    const normalizedPath = resolve(filePath);
    this.assertProjectExtension(normalizedPath);

    let canonicalPath: string;
    try {
      const fileInfo = await stat(normalizedPath);
      if (!fileInfo.isFile() || fileInfo.size === 0)
        throw new Error('The selected project is empty or is not a regular file.');
      canonicalPath = await realpath(normalizedPath);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('The selected project')) throw error;
      throw new Error('The selected project file could not be read.', { cause: error });
    }

    const candidate = new DuckDbProjectStore(this.migrationsDirectory);
    try {
      await candidate.openDatabase(canonicalPath);
      await candidate.assertMigrationLedgerExists();
      const existingMetadata = await candidate.readAndValidateMetadata();
      if (expectedProjectId && existingMetadata.id !== expectedProjectId)
        throw new Error(
          'The selected file is a different project and cannot replace this recent item.',
        );
      await candidate.migrateActiveProject();
      const metadata = await candidate.readAndValidateMetadata();
      await this.close();
      this.adopt(candidate);
      return metadata;
    } catch (error) {
      await candidate.close();
      throw this.asProjectOpenError(error, canonicalPath);
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    const instance = this.instance;
    this.connection = null;
    this.instance = null;
    this.activePath = null;
    connection?.closeSync();
    instance?.closeSync();
  }

  async migrate(): Promise<void> {
    await this.assertMigrationLedgerExists();
    await this.readAndValidateMetadata();
    await this.migrateActiveProject();
  }

  async getMetadata(): Promise<ProjectMetadata | null> {
    if (!this.connection) return null;
    return this.readAndValidateMetadata();
  }

  private async openDatabase(filePath: string): Promise<void> {
    const instance = await DuckDBInstance.create(filePath);
    try {
      const connection = await instance.connect();
      this.instance = instance;
      this.connection = connection;
      this.activePath = filePath;
    } catch (error) {
      instance.closeSync();
      throw error;
    }
  }

  private adopt(candidate: DuckDbProjectStore): void {
    this.instance = candidate.instance;
    this.connection = candidate.connection;
    this.activePath = candidate.activePath;
    candidate.instance = null;
    candidate.connection = null;
    candidate.activePath = null;
  }

  private async bootstrapMigrationLedger(): Promise<void> {
    await this.executeScript(`
      CREATE SCHEMA IF NOT EXISTS obdavi_meta;
      CREATE TABLE IF NOT EXISTS obdavi_meta.migrations (
        version INTEGER PRIMARY KEY,
        name VARCHAR NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL
      );
    `);
  }

  private async assertMigrationLedgerExists(): Promise<void> {
    const result = await this.requireConnection().runAndReadAll(
      `SELECT COUNT(*)::INTEGER AS table_count
       FROM information_schema.tables
       WHERE table_schema = 'obdavi_meta' AND table_name = 'migrations'`,
    );
    const count = Number(result.getRowsJS()[0]?.[0] ?? 0);
    if (count !== 1)
      throw new Error(
        'This file is not a supported OB-DaVi project: migration metadata is missing.',
      );
  }

  private async migrateActiveProject(): Promise<void> {
    const connection = this.requireConnection();
    const migrations = await this.loadMigrations();
    const result = await connection.runAndReadAll(
      'SELECT version, name FROM obdavi_meta.migrations ORDER BY version',
    );
    const appliedRows = result.getRowsJS();
    const applied = appliedRows.map((row) => ({
      version: Number(row[0]),
      name: String(row[1]),
    }));
    const migrationByVersion = new Map(
      migrations.map((migration) => [migration.version, migration]),
    );
    const latestAvailable = migrations.at(-1)?.version ?? 0;
    const latestApplied = applied.at(-1)?.version ?? 0;

    if (latestApplied > latestAvailable)
      throw new Error(
        `This project was created by a newer OB-DaVi version (schema ${latestApplied}).`,
      );

    for (const record of applied) {
      const migration = migrationByVersion.get(record.version);
      if (!migration || migration.name !== record.name)
        throw new Error(`Project migration history is incompatible at version ${record.version}.`);
    }
    for (let version = 1; version <= latestApplied; version += 1) {
      if (!applied.some((record) => record.version === version))
        throw new Error(`Project migration history is incomplete at version ${version}.`);
    }

    for (const migration of migrations) {
      if (migration.version <= latestApplied) continue;
      const sql = await readFile(migration.path, 'utf8');
      await connection.run('BEGIN TRANSACTION');
      try {
        await this.executeScript(sql);
        await connection.run(
          'INSERT INTO obdavi_meta.migrations (version, name, applied_at) VALUES (?, ?, current_timestamp)',
          [migration.version, migration.name],
        );
        await connection.run('COMMIT');
      } catch (error) {
        await connection.run('ROLLBACK').catch(() => undefined);
        throw new Error(
          `Could not apply project migration ${migration.version}: ${migration.name}.`,
          {
            cause: error,
          },
        );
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
    if (migrations.length === 0) throw new Error('No OB-DaVi project migrations are available.');
    for (let index = 0; index < migrations.length; index += 1) {
      if (migrations[index]?.version !== index + 1)
        throw new Error(`Project migration sequence has a gap at version ${index + 1}.`);
    }
    return migrations;
  }

  private async readAndValidateMetadata(): Promise<ProjectMetadata> {
    const result = await this.requireConnection().runAndReadAll(
      `SELECT id::VARCHAR, name, format_version::VARCHAR,
              created_at::VARCHAR, updated_at::VARCHAR
       FROM obdavi_meta.project`,
    );
    const rows = result.getRowsJS();
    if (rows.length !== 1)
      throw new Error(
        'This file is not a supported OB-DaVi project: project metadata is missing or ambiguous.',
      );
    const [id, name, formatVersion, createdAt, updatedAt] = rows[0] ?? [];
    const version = Number(formatVersion);
    if (!id || !name || !createdAt || !updatedAt || !Number.isInteger(version))
      throw new Error('This file contains invalid OB-DaVi project metadata.');
    if (version > OBDAVI_PROJECT_FORMAT_VERSION)
      throw new Error(`This project format version (${version}) is newer than this app supports.`);
    if (version < 1) throw new Error(`This project format version (${version}) is invalid.`);
    return {
      id: String(id),
      name: String(name),
      formatVersion: version,
      createdAt: String(createdAt),
      updatedAt: String(updatedAt),
    };
  }

  private async executeScript(sql: string): Promise<void> {
    const connection = this.requireConnection();
    const statements = await connection.extractStatements(sql);
    for (let index = 0; index < statements.count; index += 1) {
      const statement = await statements.prepare(index);
      try {
        await statement.run();
      } finally {
        statement.destroySync();
      }
    }
  }

  private requireConnection(): DuckDBConnection {
    if (!this.connection || !this.activePath) throw new Error('No OB-DaVi project is open.');
    return this.connection;
  }

  private assertProjectExtension(filePath: string): void {
    if (extname(filePath).toLowerCase() !== '.obdavi')
      throw new Error('OB-DaVi projects must use the .obdavi file extension.');
  }

  private asProjectOpenError(error: unknown, filePath: string): Error {
    if (
      error instanceof Error &&
      /^(This file|This project|The selected file|Project migration|Could not apply)/u.test(
        error.message,
      )
    )
      return error;
    return new Error(`Could not open OB-DaVi project “${basename(filePath)}”.`, {
      cause: error,
    });
  }
}
