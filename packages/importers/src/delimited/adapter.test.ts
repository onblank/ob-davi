import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DelimitedTextImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createFile(name: string, content: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'obdavi-delimited-'));
  directories.push(directory);
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

describe('DelimitedTextImporter', () => {
  it('detects a delimiter, normalizes duplicate and blank headers, and infers sample types', async () => {
    const path = await createFile(
      'orders.csv',
      '\uFEFFItem;Item;;Created\nWidget;3;10.50;2026-04-20\nGadget;8;2.25;2026-04-21\n',
    );
    const importer = new DelimitedTextImporter();
    const preview = await importer.preview(path);

    expect(preview.delimiter).toBe(';');
    expect(preview.hasHeader).toBe(true);
    expect(preview.columns.map((column) => column.displayName)).toEqual([
      'Item',
      'Item',
      'Column 3',
      'Created',
    ]);
    expect(preview.columns.map((column) => column.physicalName)).toEqual([
      'column_001',
      'column_002',
      'column_003',
      'column_004',
    ]);
    expect(preview.columns.map((column) => column.inferredType)).toEqual([
      'string',
      'integer',
      'decimal',
      'date',
    ]);
    expect(preview.rows).toEqual([
      ['Widget', '3', '10.50', '2026-04-20'],
      ['Gadget', '8', '2.25', '2026-04-21'],
    ]);
    const rows = [];
    for await (const row of importer.streamRows(path, {
      delimiter: preview.delimiter,
      hasHeader: preview.hasHeader,
      columnCount: preview.columns.length,
      fileSize: preview.fileSize,
      modifiedAt: preview.modifiedAt,
      encoding: preview.encoding,
    }))
      rows.push(row);
    expect(rows).toEqual([
      ['Widget', '3', '10.50', '2026-04-20'],
      ['Gadget', '8', '2.25', '2026-04-21'],
    ]);
  });

  it('supports TSV with no header and an explicit delimiter override', async () => {
    const path = await createFile('values.tsv', '1\ttrue\n2\tfalse\n');
    const preview = await new DelimitedTextImporter().preview(path, { hasHeader: false });
    expect(preview.delimiter).toBe('\t');
    expect(preview.columns.map((column) => column.displayName)).toEqual(['Column 1', 'Column 2']);
    expect(preview.columns.map((column) => column.inferredType)).toEqual(['integer', 'boolean']);
    expect(preview.rows).toEqual([
      ['1', 'true'],
      ['2', 'false'],
    ]);
  });

  it('detects Windows-1252 text and allows the user to override encoding', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-delimited-'));
    directories.push(directory);
    const path = join(directory, 'names.csv');
    await writeFile(
      path,
      Buffer.from([
        ...Buffer.from('name,city\nAndr'),
        0xe9,
        ...Buffer.from(',Montr'),
        0xe9,
        ...Buffer.from('al\n'),
      ]),
    );
    const importer = new DelimitedTextImporter();
    const detected = await importer.preview(path);
    expect(detected.encoding).toBe('windows-1252');
    expect(detected.encodingFallback).toBe(true);
    expect(detected.rows[0]).toEqual(['André', 'Montréal']);

    await expect(importer.preview(path, { encoding: 'utf-8' })).rejects.toThrow(/not valid UTF-8/u);
  });

  it('rejects rows that change width after the preview', async () => {
    const path = await createFile('ragged.csv', 'left,right\na,b\nc\n');
    const importer = new DelimitedTextImporter();
    const preview = await importer.preview(path);
    await expect(
      Array.fromAsync(
        importer.streamRows(path, {
          delimiter: preview.delimiter,
          hasHeader: preview.hasHeader,
          columnCount: preview.columns.length,
          fileSize: preview.fileSize,
          modifiedAt: preview.modifiedAt,
          encoding: preview.encoding,
        }),
      ),
    ).rejects.toThrow(/expected 2/iu);
  });

  it('rejects empty files and unsupported extensions', async () => {
    const empty = await createFile('empty.csv', '');
    const unsupported = await createFile('data.json', '{"value":1}');
    const importer = new DelimitedTextImporter();
    await expect(importer.preview(empty)).rejects.toThrow(/empty/u);
    await expect(importer.preview(unsupported)).rejects.toThrow(/CSV or TSV/u);
  });
});
