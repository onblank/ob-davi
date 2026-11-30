import { tableFromArrays, tableToIPC } from 'apache-arrow';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArrowImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('ArrowImporter', () => {
  it('discovers IPC schema, infers source types, and streams rows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-arrow-'));
    directories.push(directory);
    const path = join(directory, 'metrics.feather');
    const table = tableFromArrays({ id: new Int32Array([1, 2]), label: ['North', 'South'] });
    await writeFile(path, tableToIPC(table, 'file'));

    const importer = new ArrowImporter();
    const [object] = await importer.discoverObjects(path);
    expect(object?.metadata?.sourceFormat).toBe('arrow_ipc');
    const preview = await importer.previewObject(path, object!);

    expect(preview.columns.map((column) => column.inferredType)).toEqual(['integer', 'string']);
    expect(preview.rows).toEqual([
      ['1', 'North'],
      ['2', 'South'],
    ]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);
  });
});
