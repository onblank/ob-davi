import type {
  SourceObjectDescriptor,
  TabularFileImporter as TabularFileImporterPort,
  TabularFilePreview,
} from '@obdavi/contracts';
import { tableFromIPC } from 'apache-arrow';
import { Buffer } from 'node:buffer';
import { realpath, readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { createColumnarPreview, type ColumnarSourceColumn } from '../columnar-utils.js';

const EXTENSIONS = ['.arrow', '.feather', '.ipc'] as const;
const OBJECT_KEY = '$arrow';
const PREVIEW_ROWS = 100;
type ArrowTable = Awaited<ReturnType<typeof tableFromIPC>>;

export class ArrowImporter implements TabularFileImporterPort {
  readonly adapterKind = 'arrow' as const;
  readonly extensions = EXTENSIONS.map((extension) => extension.slice(1));

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const table = await this.readTable(canonicalPath);
    return [
      this.createDescriptor(
        canonicalPath,
        table.schema.fields.map((field) => ({
          name: field.name,
          sourceType: field.type.toString(),
          nullable: field.nullable,
        })),
      ),
    ];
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
    const table = await this.readTable(canonicalPath);
    const schema = table.schema.fields.map((field) => ({
      name: field.name,
      sourceType: field.type.toString(),
      nullable: field.nullable,
    }));
    const rows = rowsFromTable(table, PREVIEW_ROWS + 1, signal);
    if (schema.length === 0 || rows.length === 0)
      throw new Error('The selected Arrow file contains no columns or data rows.');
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
      table.numRows > PREVIEW_ROWS,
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
    const table = await this.readTable(canonicalPath);
    const currentSchema = table.schema.fields.map((field) => ({
      name: field.name,
      sourceType: field.type.toString(),
      nullable: field.nullable,
    }));
    if (!sameSchema(preview.object.metadata?.sourceSchema, currentSchema))
      throw new Error('The Arrow schema changed after preview. Preview the file again.');
    for (let rowIndex = 0; rowIndex < table.numRows; rowIndex += 1) {
      signal?.throwIfAborted();
      yield table.schema.fields.map((_field, columnIndex) =>
        normalizeCell(table.getChildAt(columnIndex)?.get(rowIndex)),
      );
    }
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
  }

  private async readTable(filePath: string) {
    try {
      const bytes = await readFile(filePath);
      return await tableFromIPC(bytes);
    } catch (error) {
      throw new Error('The selected Arrow/Feather file is invalid or unsupported.', {
        cause: error,
      });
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
      metadata: { sourceFormat: 'arrow_ipc', sourceSchema: columns },
    };
  }

  private assertObject(object: SourceObjectDescriptor): void {
    if (object.kind !== 'file_table' || object.externalKey !== OBJECT_KEY)
      throw new Error('The selected Arrow table is no longer available.');
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (!EXTENSIONS.includes(extname(inputPath).toLowerCase() as (typeof EXTENSIONS)[number]))
      throw new Error('Choose an Arrow IPC or Feather file.');
    const canonicalPath = await realpath(inputPath);
    const fileInfo = await stat(canonicalPath);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected Arrow file is empty or is not a regular file.');
    return canonicalPath;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number): Promise<void> {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The Arrow file changed after preview. Preview it again before importing.');
  }
}

function rowsFromTable(table: ArrowTable, limit: number, signal?: AbortSignal): unknown[][] {
  const rows: unknown[][] = [];
  const rowCount = Math.min(table.numRows, limit);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    signal?.throwIfAborted();
    rows.push(
      table.schema.fields.map((_field, columnIndex) =>
        table.getChildAt(columnIndex)?.get(rowIndex),
      ),
    );
  }
  return rows;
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
