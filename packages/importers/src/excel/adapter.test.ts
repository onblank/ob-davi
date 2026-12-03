import { afterEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExcelImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('ExcelImporter', () => {
  it('discovers workbook sheets and previews and streams a selected sheet', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-excel-'));
    directories.push(directory);
    const path = join(directory, 'sales.xlsx');
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        ['Product', 'Quantity'],
        ['Tea', 2],
        ['Coffee', 5],
      ]),
      'Orders',
    );
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([['Name'], ['North']]),
      'Stores',
    );
    await writeFile(path, XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }));

    const importer = new ExcelImporter();
    const objects = await importer.discoverObjects(path);
    expect(objects.map(({ displayName, kind }) => [displayName, kind])).toEqual([
      ['Orders', 'sheet'],
      ['Stores', 'sheet'],
    ]);

    const preview = await importer.previewObject(path, objects[0]!);
    expect(preview.object.externalKey).toBe('Orders');
    expect(preview.columns.map((column) => column.displayName)).toEqual(['Product', 'Quantity']);
    expect(preview.columns.map((column) => column.inferredType)).toEqual(['string', 'integer']);
    expect(preview.rows).toEqual([
      ['Tea', '2'],
      ['Coffee', '5'],
    ]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);
  });

  it('supports a sheet with no header row', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-excel-'));
    directories.push(directory);
    const path = join(directory, 'values.xlsx');
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        [3, true],
        [4, false],
      ]),
      'Values',
    );
    await writeFile(path, XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }));
    const importer = new ExcelImporter();
    const [object] = await importer.discoverObjects(path);
    const preview = await importer.previewObject(path, object!, { hasHeader: false });

    expect(preview.columns.map((column) => column.displayName)).toEqual(['Column 1', 'Column 2']);
    expect(preview.columns.map((column) => column.inferredType)).toEqual(['integer', 'boolean']);
    expect(preview.rows).toEqual([
      ['3', 'true'],
      ['4', 'false'],
    ]);
  });
});
