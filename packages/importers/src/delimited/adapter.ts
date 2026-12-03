import type {
  DelimitedTextColumn,
  DelimitedTextPreview,
  DelimitedTextImporter as DelimitedTextImporterPort,
} from '@obdavi/contracts';
import type { FieldDataType } from '@obdavi/domain';
import * as Papa from 'papaparse';
import { createReadStream } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, extname } from 'node:path';

const PREVIEW_ROWS = 100;
const SNIFF_BYTES = 64 * 1024;
const DELIMITERS = [',', '\t', ';', '|'] as const;
type Delimiter = (typeof DELIMITERS)[number];

interface ParsedRows {
  readonly rows: string[][];
}

export class DelimitedTextImporter implements DelimitedTextImporterPort {
  async preview(
    inputPath: string,
    options: {
      readonly delimiter?: Delimiter;
      readonly hasHeader?: boolean;
      readonly encoding?: 'utf-8' | 'windows-1252';
    } = {},
  ): Promise<DelimitedTextPreview> {
    const filePath = await this.validatePath(inputPath);
    const fileInfo = await stat(filePath);
    let encoding =
      options.encoding ?? ((await this.hasValidUtf8Sample(filePath)) ? 'utf-8' : 'windows-1252');
    let encodingFallback = !options.encoding && encoding === 'windows-1252';
    const detectedDelimiter = options.delimiter ?? (await this.detectDelimiter(filePath, encoding));
    const hasHeader = options.hasHeader ?? true;
    let parsed: ParsedRows;
    try {
      parsed = await this.readPreview(
        filePath,
        detectedDelimiter,
        PREVIEW_ROWS + (hasHeader ? 1 : 0),
        encoding,
      );
    } catch (error) {
      if (options.encoding || encoding !== 'utf-8' || !isUtf8DecodingError(error)) throw error;
      encoding = 'windows-1252';
      encodingFallback = true;
      parsed = await this.readPreview(
        filePath,
        detectedDelimiter,
        PREVIEW_ROWS + (hasHeader ? 1 : 0),
        encoding,
      );
    }
    if (parsed.rows.length === 0) throw new Error('The selected delimited file contains no rows.');

    const headerRow = hasHeader ? parsed.rows[0] : undefined;
    const firstDataRowIndex = hasHeader ? 1 : 0;
    const rawHeaders =
      headerRow ?? parsed.rows[0]?.map((_value, index) => `Column ${index + 1}`) ?? [];
    const width = Math.max(rawHeaders.length, ...parsed.rows.map((row) => row.length));
    const displayHeaders = Array.from({ length: width }, (_value, index) => {
      const name = rawHeaders[index]?.trim();
      return name || `Column ${index + 1}`;
    });
    const dataRows = parsed.rows.slice(firstDataRowIndex, firstDataRowIndex + PREVIEW_ROWS);
    const columns: DelimitedTextColumn[] = displayHeaders.map((displayName, index) => {
      const values = dataRows.map((row) => normalizeCell(row[index]));
      const inference = inferType(values);
      return {
        physicalName: `column_${String(index + 1).padStart(3, '0')}`,
        displayName,
        inferredType: inference.type,
        confidence: inference.confidence,
        nullable: values.some((value) => value === null),
      };
    });

    return {
      displayName: basename(filePath, extname(filePath)),
      fileSize: fileInfo.size,
      modifiedAt: fileInfo.mtimeMs,
      encoding,
      encodingFallback,
      delimiter: detectedDelimiter,
      hasHeader,
      columns,
      rows: dataRows.map((row) =>
        Array.from({ length: width }, (_value, index) => normalizeCell(row[index])),
      ),
      truncated: parsed.rows.length >= PREVIEW_ROWS + (hasHeader ? 1 : 0),
    };
  }

  async *streamRows(
    inputPath: string,
    options: {
      readonly delimiter: Delimiter;
      readonly hasHeader: boolean;
      readonly columnCount: number;
      readonly fileSize: number;
      readonly modifiedAt: number;
      readonly encoding: 'utf-8' | 'windows-1252';
      readonly signal?: AbortSignal;
    },
  ): AsyncIterable<readonly (string | null)[]> {
    const filePath = await this.validatePath(inputPath);
    await this.assertFileUnchanged(filePath, options.fileSize, options.modifiedAt);
    const parser = Papa.parse(Papa.NODE_STREAM_INPUT, {
      delimiter: options.delimiter,
      header: false,
      skipEmptyLines: 'greedy',
      dynamicTyping: false,
    });
    const pipelineCompletion = pipeline(
      createReadStream(filePath),
      createDecoder(options.encoding),
      parser,
      options.signal ? { signal: options.signal } : {},
    );
    let isHeaderRow = options.hasHeader;
    let rowNumber = 0;
    try {
      for await (const row of parser) {
        options.signal?.throwIfAborted();
        if (!Array.isArray(row)) continue;
        if (isHeaderRow) {
          isHeaderRow = false;
          continue;
        }
        rowNumber += 1;
        if (row.length !== options.columnCount)
          throw new Error(
            `Row ${rowNumber + (options.hasHeader ? 1 : 0)} has ${row.length} columns; expected ${options.columnCount}.`,
          );
        yield Array.from({ length: options.columnCount }, (_value, index) =>
          normalizeCell(row[index]),
        );
      }
      await pipelineCompletion;
    } catch (error) {
      await pipelineCompletion.catch(() => undefined);
      throw error;
    }
    await this.assertFileUnchanged(filePath, options.fileSize, options.modifiedAt);
  }

  private async validatePath(inputPath: string): Promise<string> {
    const extension = extname(inputPath).toLowerCase();
    if (extension !== '.csv' && extension !== '.tsv')
      throw new Error('Choose a CSV or TSV file for this import.');
    const filePath = await realpath(inputPath);
    const fileInfo = await stat(filePath);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected delimited file is empty or is not a regular file.');
    return filePath;
  }

  private async assertFileUnchanged(
    filePath: string,
    expectedSize: number,
    expectedModifiedAt: number,
  ) {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== expectedSize || fileInfo.mtimeMs !== expectedModifiedAt)
      throw new Error('The source file changed after preview. Preview it again before importing.');
  }

  private async detectDelimiter(
    filePath: string,
    encoding: 'utf-8' | 'windows-1252',
  ): Promise<Delimiter> {
    const file = await open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const decoder = new TextDecoder(encoding, { fatal: encoding === 'utf-8' });
      let sample: string;
      try {
        sample = decoder
          .decode(buffer.subarray(0, bytesRead), { stream: true })
          .replace(/^\uFEFF/u, '');
      } catch {
        throw new Error(
          'The file is not valid UTF-8. Choose Windows-1252 encoding and preview it again.',
        );
      }
      const result = Papa.parse<string[]>(sample, {
        header: false,
        preview: 10,
        skipEmptyLines: 'greedy',
        dynamicTyping: false,
      });
      if (result.meta.delimiter && DELIMITERS.includes(result.meta.delimiter as Delimiter))
        return result.meta.delimiter as Delimiter;
      const extension = extname(filePath).toLowerCase();
      return extension === '.tsv' ? '\t' : ',';
    } finally {
      await file.close();
    }
  }

  private async readPreview(
    filePath: string,
    delimiter: Delimiter,
    rowLimit: number,
    encoding: 'utf-8' | 'windows-1252',
  ): Promise<ParsedRows> {
    const parser = Papa.parse(Papa.NODE_STREAM_INPUT, {
      delimiter,
      header: false,
      preview: rowLimit,
      skipEmptyLines: 'greedy',
      dynamicTyping: false,
    });
    const rows: string[][] = [];
    const readable = decodeStream(createReadStream(filePath), encoding).pipe(parser);
    for await (const row of readable) {
      if (Array.isArray(row)) rows.push(row.map((value) => String(value ?? '')));
    }
    return { rows };
  }

  private async hasValidUtf8Sample(filePath: string): Promise<boolean> {
    const file = await open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead), {
        stream: true,
      });
      return true;
    } catch {
      return false;
    } finally {
      await file.close();
    }
  }
}

function decodeStream(stream: Readable, encoding: 'utf-8' | 'windows-1252'): Readable {
  return stream.pipe(createDecoder(encoding));
}

function createDecoder(encoding: 'utf-8' | 'windows-1252'): Transform {
  const decoder = new TextDecoder(encoding, { fatal: encoding === 'utf-8' });
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        callback(null, decoder.decode(chunk, { stream: true }));
      } catch {
        callback(
          new Error(
            'The file is not valid UTF-8. Choose Windows-1252 encoding and preview it again.',
          ),
        );
      }
    },
    flush(callback) {
      try {
        callback(null, decoder.decode());
      } catch {
        callback(
          new Error(
            'The file ends with an incomplete UTF-8 character. Choose Windows-1252 encoding.',
          ),
        );
      }
    },
  });
}

function normalizeCell(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  return value;
}

function isUtf8DecodingError(error: unknown): boolean {
  return error instanceof Error && /valid UTF-8|incomplete UTF-8/iu.test(error.message);
}

export function inferFieldType(values: readonly (string | null)[]): {
  type: FieldDataType;
  confidence: number;
} {
  const present = values.filter((value): value is string => value !== null);
  if (present.length === 0) return { type: 'string', confidence: 0 };
  const matches = (pattern: RegExp) => present.filter((value) => pattern.test(value.trim())).length;
  const allMatch = (pattern: RegExp) => matches(pattern) === present.length;
  const inferred: FieldDataType = allMatch(/^(?:true|false|yes|no)$/iu)
    ? 'boolean'
    : allMatch(/^[+-]?\d+$/u)
      ? 'integer'
      : allMatch(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu)
        ? 'decimal'
        : allMatch(/^\d{4}-\d{2}-\d{2}$/u) && present.every(isValidDate)
          ? 'date'
          : allMatch(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/u) && present.every(isValidDate)
            ? 'datetime'
            : 'string';
  const confidence = inferred === 'string' ? 0.65 : present.length / Math.max(1, values.length);
  return { type: inferred, confidence };
}

const inferType = inferFieldType;

function isValidDate(value: string): boolean {
  const date = new Date(value);
  return Number.isFinite(date.getTime());
}
