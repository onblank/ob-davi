import type { DelimitedTextColumn, TabularFilePreview } from '@obdavi/contracts';
import { inferFieldType } from './delimited/adapter.js';

export const FILE_PREVIEW_ROWS = 100;

export function normalizeTabularCell(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return String(value);
  return JSON.stringify(value) ?? null;
}

export function buildPreviewColumns(
  fieldNames: readonly string[],
  sampleRows: readonly (readonly unknown[])[],
): { columns: DelimitedTextColumn[]; fieldKeys: string[] } {
  const width = Math.max(fieldNames.length, ...sampleRows.map((row) => row.length));
  const fieldKeys = Array.from(
    { length: width },
    (_value, index) => fieldNames[index] || `Column ${index + 1}`,
  );
  const displayNames = uniqueDisplayNames(fieldKeys);
  const columns = displayNames.map((displayName, index) => {
    const values = sampleRows
      .slice(0, FILE_PREVIEW_ROWS)
      .map((row) => normalizeTabularCell(row[index]));
    const inference = inferFieldType(values);
    return {
      physicalName: `column_${String(index + 1).padStart(3, '0')}`,
      displayName,
      inferredType: inference.type,
      confidence: inference.confidence,
      nullable: values.some((value) => value === null),
    };
  });
  return { columns, fieldKeys };
}

export function createTabularPreview(
  preview: Omit<TabularFilePreview, 'columns' | 'fieldKeys' | 'rows' | 'truncated'>,
  fieldNames: readonly string[],
  rows: readonly (readonly unknown[])[],
): TabularFilePreview {
  const dataRows = rows.slice(0, FILE_PREVIEW_ROWS);
  const { columns, fieldKeys } = buildPreviewColumns(fieldNames, dataRows);
  return {
    ...preview,
    fieldKeys,
    columns,
    rows: dataRows.map((row) =>
      Array.from({ length: columns.length }, (_value, index) => normalizeTabularCell(row[index])),
    ),
    truncated: rows.length > FILE_PREVIEW_ROWS,
  };
}

function uniqueDisplayNames(names: readonly string[]): string[] {
  const counts = new Map<string, number>();
  return names.map((name, index) => {
    const cleaned = name.trim() || `Column ${index + 1}`;
    const occurrence = (counts.get(cleaned.toLocaleLowerCase()) ?? 0) + 1;
    counts.set(cleaned.toLocaleLowerCase(), occurrence);
    return occurrence === 1 ? cleaned : `${cleaned} (${occurrence})`;
  });
}
