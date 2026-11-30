import type {
  SourceObjectDescriptor,
  TabularFileImporter as TabularFileImporterPort,
  TabularFilePreview,
} from '@obdavi/contracts';
import { createReadStream } from 'node:fs';
import { realpath, readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, extname } from 'node:path';
import { FILE_PREVIEW_ROWS, createTabularPreview, normalizeTabularCell } from '../tabular-utils.js';

const JSON_EXTENSIONS = ['.json', '.jsonl', '.ndjson'] as const;

export class JsonImporter implements TabularFileImporterPort {
  readonly adapterKind = 'json' as const;
  readonly extensions = JSON_EXTENSIONS.map((extension) => extension.slice(1));

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    if (isLinesFile(canonicalPath)) {
      const firstRow = await this.readFirstLine(canonicalPath, signal);
      if (firstRow === null) throw new Error('The selected JSON Lines file contains no records.');
      const value = parseJsonLine(firstRow, 1);
      return [
        this.createDescriptor(
          '$lines',
          basename(canonicalPath, extname(canonicalPath)),
          0,
          inferRowKind(value),
        ),
      ];
    }

    const root = await this.readJson(canonicalPath);
    const tableArrays = discoverTableArrays(root);
    if (tableArrays.length === 0)
      throw new Error('No table-like array was found in the selected JSON document.');
    return tableArrays.map((candidate, ordinal) =>
      this.createDescriptor(candidate.key, candidate.name, ordinal, candidate.rowKind),
    );
  }

  async previewObject(
    filePath: string,
    object: SourceObjectDescriptor,
    _options: { readonly hasHeader?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<TabularFilePreview> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const fileInfo = await stat(canonicalPath);
    const rawRows = await this.readObjectRows(canonicalPath, object, FILE_PREVIEW_ROWS + 1, signal);
    if (rawRows.length === 0) throw new Error('The selected JSON object contains no records.');
    const keys = discoverFieldKeys(rawRows, object.metadata?.rowKind);
    const rows = rawRows.map((row) => rowToCells(row, keys, object.metadata?.rowKind));
    return createTabularPreview(
      {
        adapterKind: this.adapterKind,
        displayName: basename(canonicalPath, extname(canonicalPath)),
        fileSize: fileInfo.size,
        modifiedAt: fileInfo.mtimeMs,
        object,
      },
      keys,
      rows,
    );
  }

  async *streamRows(
    filePath: string,
    preview: TabularFilePreview,
    signal?: AbortSignal,
  ): AsyncIterable<readonly (string | null)[]> {
    const canonicalPath = await this.validatePath(filePath);
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    let rowNumber = 0;
    for await (const row of this.iterateObjectRows(canonicalPath, preview.object, signal)) {
      signal?.throwIfAborted();
      rowNumber += 1;
      if (inferRowKind(row) !== preview.object.metadata?.rowKind)
        throw new Error(`JSON row ${rowNumber} has a different structure from the preview.`);
      const keys = preview.fieldKeys;
      if (isRecord(row)) {
        const unexpected = Object.keys(row).filter((key) => !keys.includes(key));
        if (unexpected.length > 0)
          throw new Error(`JSON row ${rowNumber} contains fields absent from the preview.`);
      } else if (Array.isArray(row) && row.length > keys.length) {
        throw new Error(`JSON row ${rowNumber} has fields absent from the preview.`);
      }
      yield rowToCells(row, keys, preview.object.metadata?.rowKind);
    }
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
  }

  private createDescriptor(
    externalKey: string,
    displayName: string,
    ordinal: number,
    rowKind: string,
  ): SourceObjectDescriptor {
    return { externalKey, displayName, kind: 'json_table', ordinal, metadata: { rowKind } };
  }

  private async readJson(filePath: string): Promise<unknown> {
    const bytes = await readFile(filePath);
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/u, '');
    } catch {
      throw new Error('JSON files must use valid UTF-8 encoding.');
    }
    try {
      return JSON.parse(content) as unknown;
    } catch (error) {
      throw new Error('The selected JSON document is invalid.', { cause: error });
    }
  }

  private async readFirstLine(filePath: string, signal?: AbortSignal): Promise<string | null> {
    const input = createReadStream(filePath, signal ? { signal } : undefined);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        signal?.throwIfAborted();
        if (line.trim()) return line;
      }
      return null;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  private async readObjectRows(
    filePath: string,
    object: SourceObjectDescriptor,
    limit: number,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const rows: unknown[] = [];
    for await (const row of this.iterateObjectRows(filePath, object, signal)) {
      rows.push(row);
      if (rows.length >= limit) break;
    }
    return rows;
  }

  private async *iterateObjectRows(
    filePath: string,
    object: SourceObjectDescriptor,
    signal?: AbortSignal,
  ): AsyncIterable<unknown> {
    if (isLinesFile(filePath)) {
      const input = createReadStream(filePath, signal ? { signal } : undefined);
      const lines = createInterface({ input, crlfDelay: Infinity });
      let lineNumber = 0;
      try {
        for await (const line of lines) {
          signal?.throwIfAborted();
          lineNumber += 1;
          if (!line.trim()) continue;
          yield parseJsonLine(line, lineNumber);
        }
      } finally {
        lines.close();
        input.destroy();
      }
      return;
    }

    const root = await this.readJson(filePath);
    const value = selectJsonObject(root, object.externalKey);
    if (!Array.isArray(value)) throw new Error('The selected JSON table is no longer available.');
    for (const row of value) {
      signal?.throwIfAborted();
      yield row;
    }
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (
      !JSON_EXTENSIONS.includes(
        extname(inputPath).toLowerCase() as (typeof JSON_EXTENSIONS)[number],
      )
    )
      throw new Error('Choose a JSON, JSONL or NDJSON file.');
    const path = await realpath(inputPath);
    const fileInfo = await stat(path);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected JSON file is empty or is not a regular file.');
    return path;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number) {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The JSON file changed after preview. Preview it again before importing.');
  }
}

function discoverTableArrays(root: unknown): Array<{ key: string; name: string; rowKind: string }> {
  if (Array.isArray(root))
    return root.length > 0 ? [{ key: '$', name: 'Data', rowKind: inferRowKind(root[0]) }] : [];
  if (!isRecord(root)) return [];
  return Object.entries(root)
    .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]) && entry[1].length > 0)
    .map(([key, rows]) => ({ key: `$.${key}`, name: key, rowKind: inferRowKind(rows[0]) }));
}

function inferRowKind(row: unknown): string {
  return isRecord(row) ? 'object' : Array.isArray(row) ? 'array' : 'scalar';
}

function discoverFieldKeys(rows: readonly unknown[], rowKind: unknown): string[] {
  if (rowKind === 'object') {
    const keys = new Set<string>();
    for (const row of rows) if (isRecord(row)) Object.keys(row).forEach((key) => keys.add(key));
    return [...keys];
  }
  if (rowKind === 'array') {
    const width = Math.max(0, ...rows.map((row) => (Array.isArray(row) ? row.length : 0)));
    return Array.from({ length: width }, (_value, index) => `Column ${index + 1}`);
  }
  return ['Value'];
}

function rowToCells(row: unknown, keys: readonly string[], rowKind: unknown): Array<string | null> {
  if (rowKind === 'object' && isRecord(row))
    return keys.map((key) => normalizeTabularCell(row[key]));
  if (rowKind === 'array' && Array.isArray(row))
    return keys.map((_key, index) => normalizeTabularCell(row[index]));
  return [normalizeTabularCell(row)];
}

function selectJsonObject(root: unknown, externalKey: string): unknown {
  if (externalKey === '$' && Array.isArray(root)) return root;
  if (externalKey.startsWith('$.') && isRecord(root)) return root[externalKey.slice(2)];
  throw new Error('The selected JSON table is no longer available.');
}

function parseJsonLine(line: string, lineNumber: number): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch (error) {
    throw new Error(`JSON Lines record ${lineNumber} is invalid.`, { cause: error });
  }
}

function isLinesFile(filePath: string): boolean {
  return (
    extname(filePath).toLowerCase() === '.jsonl' || extname(filePath).toLowerCase() === '.ndjson'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
