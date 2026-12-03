import { DuckDBInstance } from '@duckdb/node-api';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DuckDbFileImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createDatabase(path: string, statements: readonly string[]): Promise<void> {
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();
  try {
    for (const statement of statements) await connection.run(statement);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

describe('DuckDbFileImporter', () => {
  it('discovers tables and views, previews typed values, and streams from a read-only source', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-duckdb-'));
    directories.push(directory);
    const path = join(directory, 'analytics.duckdb');
    await createDatabase(path, [
      `CREATE TABLE main."sales orders" AS
       SELECT 4::INTEGER AS id, 'Tea'::VARCHAR AS item, {'origin': 'India'} AS details`,
      `CREATE VIEW main.sales_view AS SELECT id, item FROM main."sales orders"`,
    ]);
    const modifiedBefore = (await stat(path)).mtimeMs;

    const importer = new DuckDbFileImporter();
    const objects = await importer.discoverObjects(path);
    expect(objects.map(({ displayName, kind }) => [displayName, kind])).toEqual([
      ['main.sales orders', 'table'],
      ['main.sales_view', 'view'],
    ]);
    expect(objects[0]?.metadata?.databaseKind).toBe('duckdb_database');

    const preview = await importer.previewObject(path, objects[0]!);
    expect(preview.columns.map((column) => column.inferredType)).toEqual([
      'integer',
      'string',
      'json',
    ]);
    expect(preview.rows).toEqual([['4', 'Tea', '{"origin":"India"}']]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);
    expect((await stat(path)).mtimeMs).toBe(modifiedBefore);
  });

  it('classifies an OB-DaVi project only when its metadata validates', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-duckdb-project-'));
    directories.push(directory);
    const path = join(directory, 'sample.obdavi');
    const id = randomUUID();
    await createDatabase(path, [
      'CREATE SCHEMA obdavi_meta',
      `CREATE TABLE obdavi_meta.project (
        id UUID, name VARCHAR, format_version INTEGER, created_at TIMESTAMP, updated_at TIMESTAMP
      )`,
      `INSERT INTO obdavi_meta.project VALUES
        ('${id}', 'Sample project', 1, current_timestamp, current_timestamp)`,
      'CREATE SCHEMA obdavi_raw',
      `CREATE TABLE obdavi_raw.sample (value INTEGER)`,
      `INSERT INTO obdavi_raw.sample VALUES (12)`,
    ]);

    const importer = new DuckDbFileImporter();
    const objects = await importer.discoverObjects(path);
    const projectTable = objects.find((object) => object.displayName === 'obdavi_meta.project');
    const rawTable = objects.find((object) => object.displayName === 'obdavi_raw.sample');
    expect(projectTable?.metadata?.databaseKind).toBe('obdavi_project');
    expect(projectTable?.metadata?.projectFormatVersion).toBe(1);
    expect(rawTable?.metadata?.databaseKind).toBe('obdavi_project');
  });
});
