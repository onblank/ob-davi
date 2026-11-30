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

const EXTENSIONS = ['.parquet', '.pq'] as const;
const OBJECT_KEY = '$parquet';
const PREVIEW_ROWS = 100;

export class ParquetImporter implements TabularFileImporterPort {
  readonly adapterKind = 'parquet' as const;
  readonly extensions = EXTENSIONS.map((extension) => extension.slice(1));

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const schema = await this.readSchema(canonicalPath);
    return [this.createDescriptor(canonicalPath, schema)];
  }

  async previewObject(
    filePath: string,
    object: SourceObjectDescriptor,
    _options: { readonly hasHeader?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<TabularFilePreview> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    this.assertObject(object);
    const fileInfo = await stat(canonicalPath);
    const schema = await this.readSchema(canonicalPath);
    const rows = await this.readPreviewRows(canonicalPath, signal);
    if (schema.length === 0 || rows.length === 0)
      throw new Error('The selected Parquet file contains no columns or data rows.');
    await this.assertUnchanged(canonicalPath, fileInfo.size, fileInfo.mtimeMs);
    return createColumnarPreview(
      {
        adapterKind: this.adapterKind,
        displayName: basename(canonicalPath, extname(canonicalPath)),
        fileSize: fileInfo.size,
        modifiedAt: fileInfo.mtimeMs,
        object: this.createDescriptor(canonicalPath, schema),
      },
      schema,
      rows,
      rows.length > PREVIEW_ROWS,
    );
  }

  async *streamRows(
    filePath: string,
    preview: TabularFilePreview,
    signal?: AbortSignal,
  ): AsyncIterable<readonly (string | null)[]> {
    const canonicalPath = await this.validatePath(filePath);
    this.assertObject(preview.object);
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      const currentSchema = await this.readSchema(canonicalPath);
      if (!sameSchema(preview.object.metadata?.sourceSchema, currentSchema))
        throw new Error('The Parquet schema changed after preview. Preview the file again.');
      const result = await connection.stream(
        `SELECT * FROM read_parquet(${sqlString(canonicalPath)})`,
      );
      for await (const rows of result.yieldRowsJs()) {
        signal?.throwIfAborted();
        for (const row of rows) {
          signal?.throwIfAborted();
          if (row.length > preview.columns.length)
            throw new Error('The Parquet schema changed after preview. Preview the file again.');
          yield Array.from({ length: preview.columns.length }, (_value, index) =>
            normalizeCell(row[index]),
          );
        }
      }
      await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }

  private async readSchema(filePath: string): Promise<ColumnarSourceColumn[]> {
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      const result = await connection.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet(${sqlString(filePath)})`,
      );
      return result.getRowsJS().map((row) => ({
        name: String(row[0] ?? ''),
        sourceType: String(row[1] ?? ''),
        nullable: String(row[2] ?? '').toUpperCase() !== 'NO',
      }));
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }

  private async readPreviewRows(filePath: string, signal?: AbortSignal): Promise<unknown[][]> {
    signal?.throwIfAborted();
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      const result = await connection.runAndReadUntil(
        `SELECT * FROM read_parquet(${sqlString(filePath)}) LIMIT ${PREVIEW_ROWS + 1}`,
        PREVIEW_ROWS + 1,
      );
      signal?.throwIfAborted();
      return result.getRowsJS();
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }

  private createDescriptor(
    filePath: string,
    columns: readonly ColumnarSourceColumn[],
  ): SourceObjectDescriptor {
    return {
      externalKey: OBJECT_KEY,
      displayName: basename(filePath, extname(filePath)),
      kind: 'file_table',
      ordinal: 0,
      metadata: { sourceFormat: 'parquet', sourceSchema: columns },
    };
  }

  private assertObject(object: SourceObjectDescriptor): void {
    if (object.kind !== 'file_table' || object.externalKey !== OBJECT_KEY)
      throw new Error('The selected Parquet table is no longer available.');
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (!EXTENSIONS.includes(extname(inputPath).toLowerCase() as (typeof EXTENSIONS)[number]))
      throw new Error('Choose a Parquet (.parquet or .pq) file.');
    const canonicalPath = await realpath(inputPath);
    const fileInfo = await stat(canonicalPath);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected Parquet file is empty or is not a regular file.');
    return canonicalPath;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number): Promise<void> {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The Parquet file changed after preview. Preview it again before importing.');
  }
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function normalizeCell(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (typeof value === 'object') return JSON.stringify(value) ?? null;
  return String(value);
}

function sameSchema(saved: unknown, current: readonly ColumnarSourceColumn[]): boolean {
  if (!Array.isArray(saved) || saved.length !== current.length) return false;
  return saved.every((column, index) => {
    if (typeof column !== 'object' || column === null) return false;
    const savedColumn = column as Record<string, unknown>;
    const currentColumn = current[index];
    if (!currentColumn) return false;
    return (
      savedColumn.name === currentColumn.name && savedColumn.sourceType === currentColumn.sourceType
    );
  });
}
