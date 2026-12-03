import type {
  ImportedDataset,
  DelimitedTextPreview,
  ProjectStore,
  TabularFilePreview,
} from '@obdavi/contracts';
import { normalizeProjectName, type FieldDataType, type ProjectMetadata } from '@obdavi/domain';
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

  async importDelimitedFile(
    preview: DelimitedTextPreview,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    rows: AsyncIterable<readonly (string | null)[]>,
    signal?: AbortSignal,
  ): Promise<ImportedDataset> {
    return this.importTabularFile(
      {
        adapterKind: 'delimited_text',
        displayName: preview.displayName,
        fileSize: preview.fileSize,
        modifiedAt: preview.modifiedAt,
        object: {
          externalKey: 'file',
          displayName: preview.displayName,
          kind: 'file_table',
          ordinal: 0,
          metadata: {
            delimiter: preview.delimiter,
            encoding: preview.encoding,
            hasHeader: preview.hasHeader,
          },
        },
        fieldKeys: preview.columns.map((column) => column.physicalName),
        hasHeader: preview.hasHeader,
        columns: preview.columns,
        rows: preview.rows,
        truncated: preview.truncated,
      },
      fieldTypes,
      rows,
      signal,
    );
  }

  async importTabularFile(
    preview: TabularFilePreview,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    rows: AsyncIterable<readonly (string | null)[]>,
    signal?: AbortSignal,
  ): Promise<ImportedDataset> {
    const connection = this.requireConnection();
    const metadata = await this.readAndValidateMetadata();
    const sourceId = randomUUID();
    const sourceObjectId = randomUUID();
    const datasetId = randomUUID();
    const rawName = `raw_${sourceId.replaceAll('-', '')}`;
    const preparedName = `data_${datasetId.replaceAll('-', '')}`;
    const rawRelation = `obdavi_raw.${rawName}`;
    const preparedRelation = `obdavi_data.${preparedName}`;
    const columns = validateImportColumns(preview, fieldTypes);
    const columnDefinitions = columns
      .map((column) => `${quoteIdentifier(column.physicalName)} VARCHAR`)
      .join(', ');

    await connection.run('BEGIN TRANSACTION');
    try {
      await connection.run(
        `CREATE TABLE ${quoteIdentifier('obdavi_raw')}.${quoteIdentifier(rawName)} (${columnDefinitions})`,
      );
      let rowCount = 0;
      let batch: Array<readonly (string | null)[]> = [];
      const batchSize = Math.max(1, Math.min(100, Math.floor(10000 / columns.length)));
      const insertBatch = async () => {
        if (batch.length === 0) return;
        const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`;
        const valuesPlaceholder = batch.map(() => rowPlaceholder).join(', ');
        const values = batch.flatMap((row) => row);
        await connection.run(
          `INSERT INTO ${quoteIdentifier('obdavi_raw')}.${quoteIdentifier(rawName)} VALUES ${valuesPlaceholder}`,
          values,
        );
        rowCount += batch.length;
        batch = [];
      };

      for await (const row of rows) {
        signal?.throwIfAborted();
        if (row.length !== columns.length)
          throw new Error(
            'The source file no longer matches the reviewed column structure. Preview it again.',
          );
        batch.push(row);
        if (batch.length >= batchSize) await insertBatch();
      }
      await insertBatch();
      if (rowCount === 0) throw new Error('The selected file has no data rows to import.');

      for (const column of columns) {
        const sqlType = duckDbType(column.dataType);
        const invalidResult = await connection.runAndReadAll(
          `SELECT COUNT(*)::UBIGINT FROM ${quoteIdentifier('obdavi_raw')}.${quoteIdentifier(rawName)}
           WHERE ${quoteIdentifier(column.physicalName)} IS NOT NULL
             AND TRY_CAST(${quoteIdentifier(column.physicalName)} AS ${sqlType}) IS NULL`,
        );
        const invalidCount = Number(invalidResult.getRowsJS()[0]?.[0] ?? 0);
        if (invalidCount > 0)
          throw new Error(
            `Column “${column.displayName}” has ${invalidCount} value(s) that cannot be converted to ${column.dataType}. Change its type or correct the source file.`,
          );
      }

      const preparedColumns = columns
        .map(
          (column) =>
            `CAST(${quoteIdentifier(column.physicalName)} AS ${duckDbType(column.dataType)}) AS ${quoteIdentifier(column.physicalName)}`,
        )
        .join(', ');
      await connection.run(
        `CREATE TABLE ${quoteIdentifier('obdavi_data')}.${quoteIdentifier(preparedName)} AS
         SELECT ${preparedColumns} FROM ${quoteIdentifier('obdavi_raw')}.${quoteIdentifier(rawName)}`,
      );

      const now = new Date().toISOString();
      const datasetName = normalizeProjectName(preview.object.displayName) || 'Imported dataset';
      await connection.run(
        `INSERT INTO obdavi_model.sources
         (id, adapter_kind, display_name, portable_hint, source_fingerprint, snapshot_revision, imported_at, created_at, updated_at)
         VALUES (?, CAST(? AS obdavi_model.source_adapter_kind), ?, ?, NULL, 1, ?, ?, ?)`,
        [sourceId, preview.adapterKind, preview.displayName, preview.displayName, now, now, now],
      );
      const allowedObjectKinds = new Set([
        'sheet',
        'table',
        'view',
        'json_table',
        'pdf_table',
        'file_table',
      ]);
      if (!allowedObjectKinds.has(preview.object.kind))
        throw new Error('The selected source object has an unsupported kind.');
      await connection.run(
        `INSERT INTO obdavi_model.source_objects
         (id, source_id, external_key, display_name, object_kind, ordinal, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, CAST(? AS obdavi_model.source_object_kind), ?, CAST(? AS JSON), ?, ?)`,
        [
          sourceObjectId,
          sourceId,
          preview.object.externalKey,
          preview.object.displayName,
          preview.object.kind,
          preview.object.ordinal,
          JSON.stringify(preview.object.metadata ?? {}),
          now,
          now,
        ],
      );
      await connection.run(
        `INSERT INTO obdavi_model.datasets
         (id, source_object_id, name, raw_relation_name, prepared_relation_name, row_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [datasetId, sourceObjectId, datasetName, rawRelation, preparedRelation, rowCount, now, now],
      );
      for (let index = 0; index < columns.length; index += 1) {
        const column = columns[index];
        if (!column) continue;
        await connection.run(
          `INSERT INTO obdavi_model.fields
           (id, dataset_id, source_field_key, physical_name, display_name, data_type, semantic_role, nullable, ordinal, inference_confidence, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, CAST(? AS obdavi_model.field_data_type), CAST(? AS obdavi_model.field_semantic_role), ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            datasetId,
            column.physicalName,
            column.physicalName,
            column.displayName,
            column.dataType,
            column.dataType === 'integer' || column.dataType === 'decimal'
              ? 'measure'
              : 'dimension',
            column.nullable,
            index,
            column.confidence,
            now,
            now,
          ],
        );
      }
      await connection.run('UPDATE obdavi_meta.project SET updated_at = ? WHERE id = ?', [
        now,
        metadata.id,
      ]);
      signal?.throwIfAborted();
      await connection.run('COMMIT');
      return {
        datasetId,
        sourceId,
        name: datasetName,
        rowCount,
        fields: columns.map((column) => ({
          physicalName: column.physicalName,
          displayName: column.displayName,
          dataType: column.dataType,
          confidence: column.confidence,
          nullable: column.nullable,
        })),
      };
    } catch (error) {
      await connection.run('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  async listImportedDatasets(): Promise<ImportedDataset[]> {
    const connection = this.requireConnection();
    const result = await connection.runAndReadAll(
      `SELECT id::VARCHAR, source_object_id::VARCHAR, name, row_count::VARCHAR
       FROM obdavi_model.datasets ORDER BY created_at, name`,
    );
    const datasets: ImportedDataset[] = [];
    for (const row of result.getRowsJS()) {
      const [datasetId, sourceObjectId, name, rowCount] = row;
      if (!datasetId || !sourceObjectId || !name) continue;
      const sourceResult = await connection.runAndReadAll(
        'SELECT source_id::VARCHAR FROM obdavi_model.source_objects WHERE id = ?',
        [String(sourceObjectId)],
      );
      const sourceId = String(sourceResult.getRowsJS()[0]?.[0] ?? '');
      const fieldResult = await connection.runAndReadAll(
        `SELECT physical_name, display_name, data_type::VARCHAR, inference_confidence, nullable
         FROM obdavi_model.fields WHERE dataset_id = ? ORDER BY ordinal`,
        [String(datasetId)],
      );
      datasets.push({
        datasetId: String(datasetId),
        sourceId,
        name: String(name),
        rowCount: Number(rowCount ?? 0),
        fields: fieldResult.getRowsJS().map((field) => ({
          physicalName: String(field[0]),
          displayName: String(field[1]),
          dataType: String(field[2]) as FieldDataType,
          confidence: Number(field[3] ?? 0),
          nullable: Boolean(field[4]),
        })),
      });
    }
    return datasets;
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

type ImportColumn = DelimitedTextPreview['columns'][number] & {
  readonly dataType: FieldDataType;
};

function validateImportColumns(
  preview: DelimitedTextPreview | TabularFilePreview,
  fieldTypes: Readonly<Record<string, FieldDataType>>,
): ImportColumn[] {
  if (preview.columns.length === 0 || preview.columns.length > 512)
    throw new Error('The selected file must contain between 1 and 512 columns.');
  const allowedTypes = new Set<FieldDataType>([
    'string',
    'integer',
    'decimal',
    'boolean',
    'date',
    'time',
    'datetime',
    'duration',
    'json',
  ]);
  const names = new Set(preview.columns.map((column) => column.physicalName));
  if (Object.keys(fieldTypes).some((name) => !names.has(name)))
    throw new Error('The import type selection does not match the previewed columns.');
  return preview.columns.map((column) => {
    if (!/^column_\d{3}$/u.test(column.physicalName))
      throw new Error('The import preview contains an invalid physical column name.');
    const dataType = fieldTypes[column.physicalName] ?? column.inferredType;
    if (!allowedTypes.has(dataType)) throw new Error('The selected field type is not supported.');
    return { ...column, dataType };
  });
}

function duckDbType(dataType: FieldDataType): string {
  switch (dataType) {
    case 'string':
      return 'VARCHAR';
    case 'integer':
      return 'BIGINT';
    case 'decimal':
      return 'DECIMAL(38, 10)';
    case 'boolean':
      return 'BOOLEAN';
    case 'date':
      return 'DATE';
    case 'time':
      return 'TIME';
    case 'datetime':
      return 'TIMESTAMP';
    case 'duration':
      return 'INTERVAL';
    case 'json':
      return 'JSON';
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}
