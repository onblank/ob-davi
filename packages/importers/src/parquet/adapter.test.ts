import { DuckDBInstance } from '@duckdb/node-api';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ParquetImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('ParquetImporter', () => {
  it('previews and streams typed data and nested values using DuckDB', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-parquet-'));
    directories.push(directory);
    const path = join(directory, 'orders.parquet');
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      const escapedPath = path.replaceAll("'", "''");
      await connection.run(
        `COPY (SELECT 7::INTEGER AS id, 'Tea'::VARCHAR AS item, {'origin': 'India'} AS details) TO '${escapedPath}' (FORMAT PARQUET)`,
      );
    } finally {
      connection.closeSync();
      instance.closeSync();
    }

    const importer = new ParquetImporter();
    const [object] = await importer.discoverObjects(path);
    expect(object?.metadata?.sourceFormat).toBe('parquet');
    const preview = await importer.previewObject(path, object!);

    expect(preview.columns.map((column) => column.inferredType)).toEqual([
      'integer',
      'string',
      'json',
    ]);
    expect(preview.rows).toEqual([['7', 'Tea', '{"origin":"India"}']]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);
  });
});
