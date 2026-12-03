import type {
  SourceObjectDescriptor,
  TabularFileImporter as TabularFileImporterPort,
  TabularFilePreview,
} from '@obdavi/contracts';
import { DuckDBInstance } from '@duckdb/node-api';
import { Buffer } from 'node:buffer';
import { realpath, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { createColumnarPreview, type ColumnarSourceColumn } from '../columnar-utils.js';

const EXTENSIONS = ['.duckdb', '.ddb', '.obdavi'] as const;
const PREVIEW_ROWS = 100;
const SUPPORTED_PROJECT_FORMAT_VERSION = 1;

interface DuckDbObject {
  readonly catalog: string;
  readonly schema: string;
  readonly name: string;
  readonly kind: 'table' | 'view';
  readonly columns: readonly ColumnarSourceColumn[];
  readonly databaseKind: 'obdavi_project' | 'duckdb_database';
  readonly projectFormatVersion?: number;
}

export class DuckDbFileImporter implements TabularFileImporterPort {
  readonly adapterKind = 'duckdb' as const;
  readonly extensions = EXTENSIONS.map((extension) => extension.slice(1));

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const fileInfo = await stat(canonicalPath);
    const { instance, connection } = await this.openReadOnly(canonicalPath);
    try {
      const projectMetadata = await this.readProjectMetadata(connection);
      const tableResult = await connection.runAndReadAll(
        `SELECT table_catalog, table_schema, table_name, table_type
         FROM information_schema.tables
         WHERE table_schema NOT IN ('information_schema', 'pg_catalog')
           AND table_type IN ('BASE TABLE', 'VIEW')
         ORDER BY table_catalog, table_schema, table_name`,
      );
      const rows = tableResult.getRowsJS();
      const objects: SourceObjectDescriptor[] = [];
      for (const [ordinal, row] of rows.entries()) {
        signal?.throwIfAborted();
        const catalog = String(row[0] ?? '');
        const schema = String(row[1] ?? '');
        const name = String(row[2] ?? '');
        const tableType = String(row[3] ?? '').toUpperCase();
        if (!catalog || !schema || !name) continue;
        const kind = tableType === 'VIEW' ? 'view' : 'table';
        const columns = await this.readSchema(connection, { catalog, schema, name });
        const object: DuckDbObject = {
          catalog,
          schema,
          name,
          kind,
          columns,
          databaseKind: projectMetadata ? 'obdavi_project' : 'duckdb_database',
          ...(projectMetadata ? { projectFormatVersion: projectMetadata.formatVersion } : {}),
        };
        objects.push(this.createDescriptor(object, ordinal));
      }
      if (objects.length === 0)
        throw new Error('The selected DuckDB file contains no user tables or views.');
      await this.assertUnchanged(canonicalPath, fileInfo.size, fileInfo.mtimeMs);
      return objects;
    } finally {
      connection.closeSync();
      instance.closeSync();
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
    const fileInfo = await stat(canonicalPath);
    const object = this.readDescriptor(descriptor);
    const { instance, connection } = await this.openReadOnly(canonicalPath);
    try {
      const currentSchema = await this.readSchema(connection, object);
      if (!sameSchema(object.columns, currentSchema))
        throw new Error('The DuckDB schema changed after discovery. Discover the file again.');
      const reader = await connection.runAndReadUntil(
        `${selectSql(object)} LIMIT ${PREVIEW_ROWS + 1}`,
        PREVIEW_ROWS + 1,
      );
      signal?.throwIfAborted();
      const rows = reader.getRowsJS();
      if (object.columns.length === 0 || rows.length === 0)
        throw new Error('The selected DuckDB table or view contains no columns or data rows.');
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
      connection.closeSync();
      instance.closeSync();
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
    const { instance, connection } = await this.openReadOnly(canonicalPath);
    try {
      const currentSchema = await this.readSchema(connection, object);
      if (!sameSchema(object.columns, currentSchema))
        throw new Error('The DuckDB schema changed after preview. Preview the file again.');
      const result = await connection.stream(selectSql(object));
      let rowNumber = 0;
      for await (const rows of result.yieldRowsJs()) {
        signal?.throwIfAborted();
        for (const row of rows) {
          signal?.throwIfAborted();
          rowNumber += 1;
          if (row.length !== preview.columns.length)
            throw new Error(`DuckDB row ${rowNumber} does not match the previewed schema.`);
          yield row.map(normalizeCell);
        }
      }
      await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }

  private async openReadOnly(filePath: string) {
    const instance = await DuckDBInstance.create(filePath, { access_mode: 'READ_ONLY' });
    try {
      return { instance, connection: await instance.connect() };
    } catch (error) {
      instance.closeSync();
      throw error;
    }
  }

  private async readSchema(
    connection: Awaited<ReturnType<DuckDBInstance['connect']>>,
    object: Pick<DuckDbObject, 'catalog' | 'schema' | 'name'>,
  ): Promise<ColumnarSourceColumn[]> {
    const result = await connection.runAndReadAll(`DESCRIBE ${selectSql(object)}`);
    return result.getRowsJS().map((row) => ({
      name: String(row[0] ?? ''),
      sourceType: String(row[1] ?? ''),
      nullable: String(row[2] ?? '').toUpperCase() !== 'NO',
    }));
  }

  private async readProjectMetadata(
    connection: Awaited<ReturnType<DuckDBInstance['connect']>>,
  ): Promise<{ id: string; name: string; formatVersion: number } | null> {
    try {
      const tableResult = await connection.runAndReadAll(
        `SELECT count(*) FROM information_schema.tables
         WHERE table_schema = 'obdavi_meta' AND table_name = 'project'`,
      );
      const tableCount = Number(tableResult.getRowsJS()[0]?.[0] ?? 0);
      if (tableCount !== 1) return null;
      const projectResult = await connection.runAndReadAll(
        `SELECT id::VARCHAR, name, format_version::VARCHAR FROM obdavi_meta.project LIMIT 2`,
      );
      const rows = projectResult.getRowsJS();
      if (rows.length !== 1) return null;
      const [idValue, nameValue, versionValue] = rows[0] ?? [];
      const id = String(idValue ?? '');
      const name = String(nameValue ?? '').trim();
      const formatVersion = Number(versionValue);
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id) ||
        !name ||
        !Number.isInteger(formatVersion) ||
        formatVersion < 1 ||
        formatVersion > SUPPORTED_PROJECT_FORMAT_VERSION
      )
        return null;
      return { id, name, formatVersion };
    } catch {
      return null;
    }
  }

  private createDescriptor(object: DuckDbObject, ordinal: number): SourceObjectDescriptor {
    return {
      externalKey: JSON.stringify([object.catalog, object.schema, object.name]),
      displayName: `${object.schema}.${object.name}`,
      kind: object.kind,
      ordinal,
      metadata: {
        sourceFormat: 'duckdb',
        catalog: object.catalog,
        schema: object.schema,
        objectName: object.name,
        sourceSchema: object.columns,
        databaseKind: object.databaseKind,
        ...(object.projectFormatVersion === undefined
          ? {}
          : { projectFormatVersion: object.projectFormatVersion }),
      },
    };
  }

  private readDescriptor(descriptor: SourceObjectDescriptor): DuckDbObject {
    if (descriptor.kind !== 'table' && descriptor.kind !== 'view')
      throw new Error('The selected DuckDB object is not a table or view.');
    const metadata = descriptor.metadata;
    if (
      typeof metadata?.catalog !== 'string' ||
      typeof metadata.schema !== 'string' ||
      typeof metadata.objectName !== 'string' ||
      !Array.isArray(metadata.sourceSchema)
    )
      throw new Error('The selected DuckDB object metadata is invalid.');
    const columns = metadata.sourceSchema.map((value) => {
      if (typeof value !== 'object' || value === null) throw new Error('Invalid DuckDB column.');
      const column = value as Record<string, unknown>;
      if (typeof column.name !== 'string' || typeof column.sourceType !== 'string')
        throw new Error('Invalid DuckDB column metadata.');
      return {
        name: column.name,
        sourceType: column.sourceType,
        ...(typeof column.nullable === 'boolean' ? { nullable: column.nullable } : {}),
      };
    });
    const databaseKind =
      metadata.databaseKind === 'obdavi_project' ? 'obdavi_project' : 'duckdb_database';
    const projectFormatVersion =
      typeof metadata.projectFormatVersion === 'number' ? metadata.projectFormatVersion : undefined;
    const object: DuckDbObject = {
      catalog: metadata.catalog,
      schema: metadata.schema,
      name: metadata.objectName,
      kind: descriptor.kind,
      columns,
      databaseKind,
      ...(projectFormatVersion === undefined ? {} : { projectFormatVersion }),
    };
    if (descriptor.externalKey !== JSON.stringify([object.catalog, object.schema, object.name]))
      throw new Error('The selected DuckDB object key is invalid.');
    return object;
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (!EXTENSIONS.includes(extname(inputPath).toLowerCase() as (typeof EXTENSIONS)[number]))
      throw new Error('Choose a DuckDB database file.');
    const canonicalPath = await realpath(inputPath);
    const fileInfo = await stat(canonicalPath);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected DuckDB file is empty or is not a regular file.');
    return canonicalPath;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number): Promise<void> {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The DuckDB file changed after preview. Preview it again before importing.');
  }
}

function selectSql(object: Pick<DuckDbObject, 'catalog' | 'schema' | 'name'>): string {
  return `SELECT * FROM ${quoteIdentifier(object.catalog)}.${quoteIdentifier(object.schema)}.${quoteIdentifier(object.name)}`;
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
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (typeof value === 'object') return JSON.stringify(value) ?? null;
  return String(value);
}
