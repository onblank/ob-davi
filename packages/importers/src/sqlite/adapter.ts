import type {
  SourceObjectDescriptor,
  TabularFileImporter as TabularFileImporterPort,
  TabularFilePreview,
} from '@obdavi/contracts';
import Database from 'better-sqlite3';
import { Buffer } from 'node:buffer';
import { realpath, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { createColumnarPreview, type ColumnarSourceColumn } from '../columnar-utils.js';

const EXTENSIONS = ['.sqlite', '.sqlite3', '.db', '.db3'] as const;
const PREVIEW_ROWS = 100;

interface SqliteObject {
  readonly name: string;
  readonly kind: 'table' | 'view';
  readonly columns: readonly ColumnarSourceColumn[];
}

export class SqliteFileImporter implements TabularFileImporterPort {
  readonly adapterKind = 'sqlite' as const;
  readonly extensions = EXTENSIONS.map((extension) => extension.slice(1));

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const database = this.openReadOnly(canonicalPath);
    try {
      const objects = database
        .prepare(
          `SELECT name, type FROM sqlite_master
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
           ORDER BY type, name`,
        )
        .all() as Array<{ name: string; type: 'table' | 'view' }>;
      const descriptors = objects.map((entry, ordinal) => {
        signal?.throwIfAborted();
        const object: SqliteObject = {
          name: entry.name,
          kind: entry.type,
          columns: this.readSchema(database, entry.name),
        };
        return this.createDescriptor(object, ordinal);
      });
      if (descriptors.length === 0)
        throw new Error('The selected SQLite file contains no user tables or views.');
      return descriptors;
    } finally {
      database.close();
    }
  }

  async previewObject(
    filePath: string,
    descriptor: SourceObjectDescriptor,
    _options: { readonly hasHeader?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<TabularFilePreview> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const object = this.readDescriptor(descriptor);
    const fileInfo = await stat(canonicalPath);
    const database = this.openReadOnly(canonicalPath);
    try {
      this.assertObjectExists(database, object);
      const statement = database
        .prepare(`${selectSql(object)} LIMIT ${PREVIEW_ROWS + 1}`)
        .raw(true);
      const rows = statement.all() as unknown[][];
      if (object.columns.length === 0 || rows.length === 0)
        throw new Error('The selected SQLite table or view contains no columns or data rows.');
      await this.assertUnchanged(canonicalPath, fileInfo.size, fileInfo.mtimeMs);
      return createColumnarPreview(
        {
          adapterKind: this.adapterKind,
          displayName: basename(canonicalPath, extname(canonicalPath)),
          fileSize: fileInfo.size,
          modifiedAt: fileInfo.mtimeMs,
          object: descriptor,
        },
        object.columns,
        rows,
        rows.length > PREVIEW_ROWS,
      );
    } finally {
      database.close();
    }
  }

  async *streamRows(
    filePath: string,
    preview: TabularFilePreview,
    signal?: AbortSignal,
  ): AsyncIterable<readonly (string | null)[]> {
    const canonicalPath = await this.validatePath(filePath);
    const object = this.readDescriptor(preview.object);
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    const database = this.openReadOnly(canonicalPath);
    try {
      this.assertObjectExists(database, object);
      const statement = database.prepare(selectSql(object)).raw(true);
      let rowNumber = 0;
      for (const row of statement.iterate() as IterableIterator<unknown[]>) {
        signal?.throwIfAborted();
        rowNumber += 1;
        if (row.length !== preview.columns.length)
          throw new Error(`SQLite row ${rowNumber} does not match the previewed schema.`);
        yield row.map(normalizeCell);
      }
      await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    } finally {
      database.close();
    }
  }

  private openReadOnly(filePath: string): Database.Database {
    const database = new Database(filePath, { readonly: true, fileMustExist: true });
    database.pragma('query_only = ON');
    return database;
  }

  private readSchema(database: Database.Database, tableName: string): ColumnarSourceColumn[] {
    const rows = database
      .prepare(`PRAGMA table_xinfo(${quoteIdentifier(tableName)})`)
      .all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
      hidden: number;
    }>;
    return rows
      .filter((row) => row.hidden !== 1)
      .map((row) => ({
        name: row.name,
        sourceType: row.type || 'ANY',
        nullable: row.notnull === 0 && row.pk === 0,
      }));
  }

  private createDescriptor(object: SqliteObject, ordinal: number): SourceObjectDescriptor {
    return {
      externalKey: JSON.stringify([object.kind, object.name]),
      displayName: object.name,
      kind: object.kind,
      ordinal,
      metadata: { sourceFormat: 'sqlite', objectName: object.name, sourceSchema: object.columns },
    };
  }

  private readDescriptor(descriptor: SourceObjectDescriptor): SqliteObject {
    if (descriptor.kind !== 'table' && descriptor.kind !== 'view')
      throw new Error('The selected SQLite object is not a table or view.');
    if (typeof descriptor.metadata?.objectName !== 'string')
      throw new Error('The selected SQLite object metadata is invalid.');
    const columnsValue = descriptor.metadata.sourceSchema;
    if (!Array.isArray(columnsValue)) throw new Error('The selected SQLite schema is invalid.');
    const columns = columnsValue.map((value) => {
      if (typeof value !== 'object' || value === null) throw new Error('Invalid SQLite column.');
      const column = value as Record<string, unknown>;
      if (typeof column.name !== 'string' || typeof column.sourceType !== 'string')
        throw new Error('Invalid SQLite column metadata.');
      return {
        name: column.name,
        sourceType: column.sourceType,
        ...(typeof column.nullable === 'boolean' ? { nullable: column.nullable } : {}),
      };
    });
    if (
      descriptor.externalKey !== JSON.stringify([descriptor.kind, descriptor.metadata.objectName])
    )
      throw new Error('The selected SQLite object key is invalid.');
    return { name: descriptor.metadata.objectName, kind: descriptor.kind, columns };
  }

  private assertObjectExists(database: Database.Database, object: SqliteObject): void {
    const row = database
      .prepare('SELECT type FROM sqlite_master WHERE name = ? AND type = ?')
      .get(object.name, object.kind) as { type: string } | undefined;
    if (!row) throw new Error('The selected SQLite table or view is no longer available.');
    const current = this.readSchema(database, object.name);
    if (!sameSchema(object.columns, current))
      throw new Error('The SQLite schema changed after preview. Preview the file again.');
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (!EXTENSIONS.includes(extname(inputPath).toLowerCase() as (typeof EXTENSIONS)[number]))
      throw new Error('Choose a SQLite database file.');
    const canonicalPath = await realpath(inputPath);
    const fileInfo = await stat(canonicalPath);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected SQLite file is empty or is not a regular file.');
    return canonicalPath;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number): Promise<void> {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The SQLite file changed after preview. Preview it again before importing.');
  }
}

function selectSql(object: SqliteObject): string {
  const columns = object.columns.map((column) => quoteIdentifier(column.name)).join(', ');
  if (!columns) throw new Error('The selected SQLite object has no visible columns.');
  return `SELECT ${columns} FROM ${quoteIdentifier(object.name)}`;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function sameSchema(
  expected: readonly ColumnarSourceColumn[],
  actual: readonly ColumnarSourceColumn[],
): boolean {
  return (
    expected.length === actual.length &&
    expected.every(
      (column, index) =>
        column.name === actual[index]?.name && column.sourceType === actual[index]?.sourceType,
    )
  );
}

function normalizeCell(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value) ?? null;
  return String(value);
}
