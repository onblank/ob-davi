import type {
  SourceObjectDescriptor,
  TabularFileImporter as TabularFileImporterPort,
  TabularFilePreview,
} from '@obdavi/contracts';
import * as XLSX from 'xlsx';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { FILE_PREVIEW_ROWS, createTabularPreview, normalizeTabularCell } from '../tabular-utils.js';

const EXCEL_EXTENSIONS = ['.xlsx', '.xls', '.xlsm', '.xlsb', '.ods'] as const;

export class ExcelImporter implements TabularFileImporterPort {
  readonly adapterKind = 'excel' as const;
  readonly extensions = EXCEL_EXTENSIONS.map((extension) => extension.slice(1));

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const workbook = await readWorkbook(canonicalPath);
    signal?.throwIfAborted();
    return workbook.SheetNames.map((sheetName, ordinal) => ({
      externalKey: sheetName,
      displayName: sheetName,
      kind: 'sheet',
      ordinal,
      metadata: { sheetIndex: ordinal },
    }));
  }

  async previewObject(
    filePath: string,
    object: SourceObjectDescriptor,
    options: { readonly hasHeader?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<TabularFilePreview> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const fileInfo = await stat(canonicalPath);
    const workbook = await readWorkbook(canonicalPath);
    const sheet = workbook.Sheets[object.externalKey];
    if (!sheet || object.kind !== 'sheet')
      throw new Error('The selected workbook sheet is missing.');
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: true,
      defval: null,
      blankrows: false,
    });
    if (rows.length === 0) throw new Error('The selected workbook sheet has no data rows.');
    const hasHeader = options.hasHeader ?? true;
    const rawHeader = hasHeader ? (rows[0] ?? []) : [];
    const width = Math.max(
      rawHeader.length,
      ...rows.slice(0, FILE_PREVIEW_ROWS + 1).map((row) => row.length),
    );
    const fieldNames = Array.from({ length: width }, (_value, index) =>
      hasHeader
        ? (normalizeTabularCell(rawHeader[index]) ?? `Column ${index + 1}`)
        : `Column ${index + 1}`,
    );
    const dataRows = rows.slice(hasHeader ? 1 : 0);
    return createTabularPreview(
      {
        adapterKind: this.adapterKind,
        displayName: basename(canonicalPath, extname(canonicalPath)),
        fileSize: fileInfo.size,
        modifiedAt: fileInfo.mtimeMs,
        object,
        hasHeader,
      },
      fieldNames,
      dataRows,
    );
  }

  async *streamRows(
    filePath: string,
    preview: TabularFilePreview,
    signal?: AbortSignal,
  ): AsyncIterable<readonly (string | null)[]> {
    const canonicalPath = await this.validatePath(filePath);
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    const workbook = await readWorkbook(canonicalPath);
    const sheet = workbook.Sheets[preview.object.externalKey];
    if (!sheet) throw new Error('The selected workbook sheet is missing. Preview the file again.');
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: true,
      defval: null,
      blankrows: false,
    });
    const dataRows = rows.slice(preview.hasHeader ? 1 : 0);
    for (const [index, row] of dataRows.entries()) {
      signal?.throwIfAborted();
      if (row.length > preview.columns.length)
        throw new Error(
          `Workbook row ${index + 1} has columns that were not present in the preview.`,
        );
      yield Array.from({ length: preview.columns.length }, (_value, columnIndex) =>
        normalizeTabularCell(row[columnIndex]),
      );
    }
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (
      !EXCEL_EXTENSIONS.includes(
        extname(inputPath).toLowerCase() as (typeof EXCEL_EXTENSIONS)[number],
      )
    )
      throw new Error('Choose an Excel workbook file.');
    const path = await realpath(inputPath);
    const fileInfo = await stat(path);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected workbook is empty or is not a regular file.');
    return path;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number) {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The workbook changed after preview. Preview it again before importing.');
  }
}

async function readWorkbook(filePath: string): Promise<XLSX.WorkBook> {
  const contents = await readFile(filePath);
  return XLSX.read(contents, { type: 'buffer', bookVBA: false, cellDates: true, raw: true });
}
