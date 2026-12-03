import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createFile(name: string, contents: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'obdavi-json-'));
  directories.push(directory);
  const path = join(directory, name);
  await writeFile(path, contents);
  return path;
}

describe('JsonImporter', () => {
  it('discovers top-level table arrays and preserves nested fields as JSON', async () => {
    const path = await createFile(
      'workspace.json',
      JSON.stringify({
        orders: [
          { item: 'Tea', quantity: 2, details: { origin: 'India' } },
          { item: 'Coffee', quantity: 5, details: { origin: 'Peru' } },
        ],
        stores: [{ name: 'North' }],
        settings: { currency: 'EUR' },
      }),
    );
    const importer = new JsonImporter();
    const objects = await importer.discoverObjects(path);
    expect(objects.map((object) => object.externalKey)).toEqual(['$.orders', '$.stores']);

    const preview = await importer.previewObject(path, objects[0]!);
    expect(preview.columns.map((column) => column.displayName)).toEqual([
      'item',
      'quantity',
      'details',
    ]);
    expect(preview.columns.map((column) => column.inferredType)).toEqual([
      'string',
      'integer',
      'string',
    ]);
    expect(preview.rows).toEqual([
      ['Tea', '2', '{"origin":"India"}'],
      ['Coffee', '5', '{"origin":"Peru"}'],
    ]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);
  });

  it('discovers a root array and handles JSONL incrementally', async () => {
    const jsonPath = await createFile('root.json', '[{"id":1},{"id":2}]');
    const jsonImporter = new JsonImporter();
    const [rootObject] = await jsonImporter.discoverObjects(jsonPath);
    expect(rootObject?.externalKey).toBe('$');

    const linesPath = await createFile('events.ndjson', '{"id":1}\n{"id":2}\n');
    const [linesObject] = await jsonImporter.discoverObjects(linesPath);
    const preview = await jsonImporter.previewObject(linesPath, linesObject!);
    expect(preview.columns.map((column) => column.displayName)).toEqual(['id']);
    expect(await Array.fromAsync(jsonImporter.streamRows(linesPath, preview))).toEqual([
      ['1'],
      ['2'],
    ]);
  });

  it('rejects fields that appear after the reviewed preview', async () => {
    const rows = Array.from({ length: 101 }, (_value, index) => ({ id: index }));
    rows.push({ id: 101, extra: true } as (typeof rows)[number]);
    const path = await createFile('changing.json', JSON.stringify(rows));
    const importer = new JsonImporter();
    const [object] = await importer.discoverObjects(path);
    const preview = await importer.previewObject(path, object!);
    await expect(Array.fromAsync(importer.streamRows(path, preview))).rejects.toThrow(
      /absent from the preview/u,
    );
  });
});
