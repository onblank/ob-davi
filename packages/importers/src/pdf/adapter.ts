import type {
  SourceObjectDescriptor,
  TabularFileImporter as TabularFileImporterPort,
  TabularFilePreview,
} from '@obdavi/contracts';
import { realpath, readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { inferFieldType } from '../delimited/adapter.js';
import { createTabularPreview, normalizeTabularCell } from '../tabular-utils.js';
import { scorePdfTable, type PdfTableConfidenceFactors } from './confidence.js';

const EXTENSION = '.pdf';
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_PAGES = 500;
const MAX_TEXT_ITEMS_PER_PAGE = 50_000;
const MIN_TABLE_ROWS = 3;
const MAX_TABLE_COLUMNS = 32;
const NO_OCR_MESSAGE =
  'This PDF does not contain reliable text-based tabular data. Scanned documents require OCR, which is not supported in OB-DaVi v1.';

interface TextItem {
  readonly str: string;
  readonly transform: readonly number[];
  readonly width: number;
  readonly height: number;
}

interface PositionedItem {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface PdfLine {
  readonly y: number;
  readonly height: number;
  readonly cells: readonly { readonly text: string; readonly x: number }[];
}

interface PdfCandidate {
  readonly pageNumber: number;
  readonly tableNumber: number;
  readonly rows: readonly (readonly string[])[];
  readonly columnStarts: readonly number[];
  readonly header: boolean;
  readonly confidence: number;
  readonly confidenceLevel: 'high' | 'medium' | 'low';
  readonly factors: PdfTableConfidenceFactors;
}

export class PdfTableImporter implements TabularFileImporterPort {
  readonly adapterKind = 'pdf' as const;
  readonly extensions = [EXTENSION.slice(1)];

  async discoverObjects(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    signal?.throwIfAborted();
    const canonicalPath = await this.validatePath(filePath);
    const fileInfo = await stat(canonicalPath);
    const extraction = await this.extractCandidates(canonicalPath, signal);
    await this.assertUnchanged(canonicalPath, fileInfo.size, fileInfo.mtimeMs);
    if (extraction.textItemCount === 0) throw new Error(NO_OCR_MESSAGE);
    const importable = extraction.candidates.filter(
      (candidate) => candidate.confidenceLevel !== 'low',
    );
    if (importable.length === 0)
      throw new Error('No PDF table candidates met the minimum confidence threshold for preview.');
    return importable.map((candidate) => this.createDescriptor(candidate));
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
    const candidate = this.readCandidateDescriptor(object);
    const extraction = await this.extractCandidates(canonicalPath, signal);
    await this.assertUnchanged(canonicalPath, fileInfo.size, fileInfo.mtimeMs);
    const current = extraction.candidates.find(
      (item) =>
        item.pageNumber === candidate.pageNumber && item.tableNumber === candidate.tableNumber,
    );
    if (!current || current.confidenceLevel !== candidate.confidenceLevel)
      throw new Error('The selected PDF table changed after discovery. Discover the file again.');
    if (current.confidenceLevel === 'low')
      throw new Error('This PDF table has low extraction confidence and cannot be imported.');

    const dataRows = current.header ? current.rows.slice(1) : current.rows;
    const fieldNames = current.header
      ? (current.rows[0] ?? [])
      : current.columnStarts.map((_x, index) => `Column ${index + 1}`);
    return createTabularPreview(
      {
        adapterKind: this.adapterKind,
        displayName: basename(canonicalPath, extname(canonicalPath)),
        fileSize: fileInfo.size,
        modifiedAt: fileInfo.mtimeMs,
        object: this.createDescriptor(current),
        hasHeader: current.header,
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
    const selected = this.readCandidateDescriptor(preview.object);
    if (selected.confidenceLevel === 'low')
      throw new Error('This PDF table has low extraction confidence and cannot be imported.');
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
    const extraction = await this.extractCandidates(canonicalPath, signal);
    const current = extraction.candidates.find(
      (item) =>
        item.pageNumber === selected.pageNumber && item.tableNumber === selected.tableNumber,
    );
    if (!current || current.confidenceLevel !== selected.confidenceLevel)
      throw new Error('The PDF table changed after preview. Preview the file again.');
    const dataRows = current.header ? current.rows.slice(1) : current.rows;
    if (dataRows.length === 0) throw new Error('The selected PDF table contains no data rows.');
    for (const [index, row] of dataRows.entries()) {
      signal?.throwIfAborted();
      if (row.length !== preview.columns.length)
        throw new Error(`PDF table row ${index + 1} no longer matches its preview.`);
      yield row.map(normalizeTabularCell);
    }
    await this.assertUnchanged(canonicalPath, preview.fileSize, preview.modifiedAt);
  }

  private async extractCandidates(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ candidates: PdfCandidate[]; textItemCount: number }> {
    const bytes = new Uint8Array(await readFile(filePath));
    const loadingTask = getDocument({
      data: bytes,
      useSystemFonts: false,
      disableFontFace: true,
    });
    try {
      const document = await loadingTask.promise;
      if (document.numPages > MAX_PAGES)
        throw new Error(`PDF files are limited to ${MAX_PAGES} pages for local table extraction.`);
      const candidates: PdfCandidate[] = [];
      let textItemCount = 0;
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
        signal?.throwIfAborted();
        const page = await document.getPage(pageNumber);
        try {
          const content = await page.getTextContent();
          if (content.items.length > MAX_TEXT_ITEMS_PER_PAGE)
            throw new Error(
              `PDF page ${pageNumber} contains too many text items to inspect safely.`,
            );
          const positioned = content.items.flatMap((item) => {
            if (!isTextItem(item)) return [];
            const text = item.str.replace(/\s+/gu, ' ').trim();
            if (!text) return [];
            const x = item.transform[4];
            const y = item.transform[5];
            const horizontalScale = item.transform[0];
            if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(item.transform[1]) > 0.15)
              return [];
            if (Math.abs(horizontalScale) < 0.1) return [];
            return [
              {
                text,
                x,
                y,
                width: Math.max(0, item.width),
                height: Math.max(0, item.height),
              } satisfies PositionedItem,
            ];
          });
          textItemCount += positioned.length;
          candidates.push(...findPageCandidates(positioned, pageNumber));
        } finally {
          page.cleanup();
        }
      }
      return { candidates, textItemCount };
    } finally {
      await loadingTask.destroy();
    }
  }

  private createDescriptor(candidate: PdfCandidate): SourceObjectDescriptor {
    const externalKey = `page:${candidate.pageNumber}:table:${candidate.tableNumber}`;
    return {
      externalKey,
      displayName: `Page ${candidate.pageNumber} · table ${candidate.tableNumber}`,
      kind: 'pdf_table',
      ordinal: candidate.tableNumber - 1,
      metadata: {
        pageNumber: candidate.pageNumber,
        tableNumber: candidate.tableNumber,
        confidence: candidate.confidence,
        confidenceLevel: candidate.confidenceLevel,
        confidenceFactors: candidate.factors,
        hasHeader: candidate.header,
      },
    };
  }

  private readCandidateDescriptor(object: SourceObjectDescriptor): {
    pageNumber: number;
    tableNumber: number;
    confidenceLevel: PdfCandidate['confidenceLevel'];
  } {
    const pageNumber = object.metadata?.pageNumber;
    const tableNumber = object.metadata?.tableNumber;
    const confidenceLevel = object.metadata?.confidenceLevel;
    if (
      object.kind !== 'pdf_table' ||
      !Number.isInteger(pageNumber) ||
      !Number.isInteger(tableNumber) ||
      (confidenceLevel !== 'high' && confidenceLevel !== 'medium' && confidenceLevel !== 'low') ||
      object.externalKey !== `page:${String(pageNumber)}:table:${String(tableNumber)}`
    )
      throw new Error('The selected PDF table descriptor is invalid.');
    return {
      pageNumber: pageNumber as number,
      tableNumber: tableNumber as number,
      confidenceLevel,
    };
  }

  private async validatePath(inputPath: string): Promise<string> {
    if (extname(inputPath).toLowerCase() !== EXTENSION) throw new Error('Choose a PDF file.');
    const canonicalPath = await realpath(inputPath);
    const fileInfo = await stat(canonicalPath);
    if (!fileInfo.isFile() || fileInfo.size === 0)
      throw new Error('The selected PDF is empty or is not a regular file.');
    if (fileInfo.size > MAX_FILE_BYTES)
      throw new Error('PDF files larger than 100 MB are not supported for local extraction.');
    return canonicalPath;
  }

  private async assertUnchanged(filePath: string, size: number, modifiedAt: number): Promise<void> {
    const fileInfo = await stat(filePath);
    if (fileInfo.size !== size || fileInfo.mtimeMs !== modifiedAt)
      throw new Error('The PDF changed after preview. Preview it again before importing.');
  }
}

function findPageCandidates(items: readonly PositionedItem[], pageNumber: number): PdfCandidate[] {
  if (items.length === 0) return [];
  const heights = items.map((item) => item.height).filter((height) => height > 0);
  const rowTolerance = Math.max(1.5, median(heights) * 0.45);
  const lines = groupLines(items, rowTolerance);
  const tableLines = lines.filter((line) => line.cells.length >= 2);
  const runs: PdfLine[][] = [];
  let current: PdfLine[] = [];
  for (const line of tableLines) {
    const previous = current.at(-1);
    if (previous && previous.y - line.y > Math.max(28, median(heights) * 3)) {
      if (current.length >= MIN_TABLE_ROWS) runs.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length >= MIN_TABLE_ROWS) runs.push(current);

  return runs.flatMap((run, runIndex) => {
    const candidate = scoreCandidate(run, pageNumber, runIndex + 1);
    return candidate ? [candidate] : [];
  });
}

function groupLines(items: readonly PositionedItem[], rowTolerance: number): PdfLine[] {
  const sorted = [...items].sort((left, right) => right.y - left.y || left.x - right.x);
  const groups: PositionedItem[][] = [];
  for (const item of sorted) {
    const group = groups.at(-1);
    const referenceY = group?.[0]?.y;
    if (group && referenceY !== undefined && Math.abs(referenceY - item.y) <= rowTolerance)
      group.push(item);
    else groups.push([item]);
  }
  return groups.map((group) => {
    const positioned = [...group].sort((left, right) => left.x - right.x);
    const medianHeight = median(
      positioned.map((item) => item.height).filter((height) => height > 0),
    );
    const mergeGap = Math.max(2.5, medianHeight * 0.7);
    const cells: Array<{ text: string; x: number; right: number }> = [];
    for (const item of positioned) {
      const previous = cells.at(-1);
      if (previous && item.x - previous.right <= mergeGap) {
        previous.text = `${previous.text} ${item.text}`;
        previous.right = Math.max(previous.right, item.x + item.width);
      } else cells.push({ text: item.text, x: item.x, right: item.x + item.width });
    }
    return {
      y: median(positioned.map((item) => item.y)),
      height: medianHeight,
      cells: cells.map(({ text, x }) => ({ text: text.trim(), x })),
    };
  });
}

function scoreCandidate(
  lines: readonly PdfLine[],
  pageNumber: number,
  tableNumber: number,
): PdfCandidate | null {
  const counts = lines.map((line) => line.cells.length);
  const columnCount = mode(counts);
  if (columnCount < 2 || columnCount > MAX_TABLE_COLUMNS) return null;
  const consistentLines = lines.filter((line) => line.cells.length === columnCount);
  if (consistentLines.length < MIN_TABLE_ROWS) return null;
  const consistency = consistentLines.length / lines.length;
  const rows = consistentLines.map((line) => line.cells.map((cell) => cell.text));
  const starts = Array.from({ length: columnCount }, (_value, columnIndex) =>
    median(consistentLines.map((line) => line.cells[columnIndex]?.x ?? 0)),
  );
  const alignments = starts.map((start, columnIndex) => {
    const deviations = consistentLines.map((line) =>
      Math.abs((line.cells[columnIndex]?.x ?? start) - start),
    );
    return Math.max(0, 1 - mean(deviations) / 18);
  });
  const alignment = mean(alignments);
  const occupancy = rows.flat().filter((cell) => cell.length > 0).length;
  const density = occupancy / (rows.length * columnCount);
  const headerPlausibility = scoreHeader(rows);
  const header = headerPlausibility >= 0.6;
  const dataRows = header ? rows.slice(1) : rows;
  const typeConsistency = mean(
    Array.from(
      { length: columnCount },
      (_value, columnIndex) =>
        inferFieldType(dataRows.map((row) => row[columnIndex] ?? null)).confidence,
    ),
  );
  const factors: PdfTableConfidenceFactors = {
    alignment,
    rowConsistency: consistency,
    density,
    headerPlausibility,
    typeConsistency,
  };
  const confidence = scorePdfTable(factors);
  return {
    pageNumber,
    tableNumber,
    rows,
    columnStarts: starts,
    header,
    confidence: confidence.score,
    confidenceLevel: confidence.level,
    factors,
  };
}

function scoreHeader(rows: readonly (readonly string[])[]): number {
  const header = rows[0] ?? [];
  if (header.length < 2) return 0;
  const textLike = header.filter((value) => value.length > 0 && !looksLikeScalar(value)).length;
  const unique = new Set(header.map((value) => value.toLocaleLowerCase())).size;
  const textRatio = textLike / header.length;
  const uniqueness = unique / header.length;
  const following = rows.slice(1, 6);
  const dataPattern = mean(
    header.map((_value, columnIndex) => {
      const values = following.map((row) => row[columnIndex] ?? '');
      return values.length > 0 && values.every((value) => looksLikeScalar(value)) ? 1 : 0;
    }),
  );
  return Math.max(0, Math.min(1, textRatio * 0.55 + uniqueness * 0.25 + dataPattern * 0.2));
}

function looksLikeScalar(value: string): boolean {
  return /^[+-]?(?:\d+(?:[.,]\d+)?|\d{4}[-/]\d{1,2}[-/]\d{1,2}|true|false|yes|no)$/iu.test(
    value.trim(),
  );
}

function isTextItem(value: unknown): value is TextItem {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.str === 'string' &&
    Array.isArray(candidate.transform) &&
    candidate.transform.length >= 6 &&
    candidate.transform.every((entry) => typeof entry === 'number') &&
    typeof candidate.width === 'number' &&
    typeof candidate.height === 'number'
  );
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const center = sorted[middle] ?? 0;
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? center) + center) / 2 : center;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function mode(values: readonly number[]): number {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return (
    [...counts.entries()].sort((left, right) => right[1] - left[1] || right[0] - left[0])[0]?.[0] ??
    0
  );
}
