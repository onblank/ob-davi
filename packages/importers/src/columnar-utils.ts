import type { DelimitedTextColumn, TabularFilePreview } from '@obdavi/contracts';
import type { FieldDataType } from '@obdavi/domain';
import { createTabularPreview, normalizeTabularCell } from './tabular-utils.js';

export interface ColumnarSourceColumn {
  readonly name: string;
  readonly sourceType: string;
  readonly nullable?: boolean;
}

export function createColumnarPreview(
  preview: Omit<TabularFilePreview, 'columns' | 'fieldKeys' | 'rows' | 'truncated'>,
  sourceColumns: readonly ColumnarSourceColumn[],
  rows: readonly (readonly unknown[])[],
  truncated: boolean,
): TabularFilePreview {
  const base = createTabularPreview(
    preview,
    sourceColumns.map((column) => column.name),
    rows,
  );
  const columns: DelimitedTextColumn[] = base.columns.map((column, index) => ({
    ...column,
    inferredType: mapSourceType(sourceColumns[index]?.sourceType ?? '', column.inferredType),
    nullable:
      sourceColumns[index]?.nullable ??
      rows.some((row) => row[index] === null || row[index] === undefined),
  }));
  return {
    ...base,
    columns,
    rows: rows
      .slice(0, base.rows.length)
      .map((row) =>
        Array.from({ length: columns.length }, (_value, index) => normalizeTabularCell(row[index])),
      ),
    truncated,
  };
}

export function mapSourceType(sourceType: string, fallback: FieldDataType): FieldDataType {
  const type = sourceType.toUpperCase();
  if (/^(BOOL|BOOLEAN)$/u.test(type)) return 'boolean';
  if (
    /^(TINYINT|SMALLINT|INTEGER|INT|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|INT8|INT16|INT32|INT64|UINT8|UINT16|UINT32|UINT64)(\b|\()/u.test(
      type,
    )
  )
    return 'integer';
  if (/^(DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|FLOAT32|FLOAT64)(\b|\()/u.test(type)) return 'decimal';
  if (/^(DATE|DATE32|DATE64)(\b|\()/u.test(type)) return 'date';
  if (/^(TIME|TIME32|TIME64)(\b|\()/u.test(type)) return 'time';
  if (/^(TIMESTAMP|DATETIME)(\b|\()/u.test(type)) return 'datetime';
  if (/^(INTERVAL|DURATION)\b/u.test(type)) return 'duration';
  if (/^(STRUCT|LIST|ARRAY|MAP|UNION|JSON|FIXEDSIZELIST)(\b|\()/u.test(type)) return 'json';
  return fallback;
}
