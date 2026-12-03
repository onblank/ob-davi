import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteFileImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('SqliteFileImporter', () => {
  it('discovers tables and views and imports a selected object read-only', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'obdavi-sqlite-'));
    directories.push(directory);
    const path = join(directory, 'sales.sqlite');
    const database = new Database(path);
    database.exec(`
      CREATE TABLE "sales orders" (id INTEGER PRIMARY KEY, item TEXT NOT NULL, amount REAL);
      INSERT INTO "sales orders" VALUES (1, 'Tea', 2.5), (2, 'Coffee', 4.25);
      CREATE VIEW sale_items AS SELECT item, amount FROM "sales orders";
    `);
    database.close();

    const importer = new SqliteFileImporter();
    const objects = await importer.discoverObjects(path);
    expect(objects.map(({ displayName, kind }) => [displayName, kind])).toEqual([
      ['sales orders', 'table'],
      ['sale_items', 'view'],
    ]);

    const preview = await importer.previewObject(path, objects[0]!);
    expect(preview.columns.map((column) => column.inferredType)).toEqual([
      'integer',
      'string',
      'decimal',
    ]);
    expect(preview.rows).toEqual([
      ['1', 'Tea', '2.5'],
      ['2', 'Coffee', '4.25'],
    ]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);

    const readOnly = new Database(path, { readonly: true, fileMustExist: true });
    expect(() => readOnly.exec('CREATE TABLE should_not_exist (id INTEGER)')).toThrow();
    readOnly.close();
  });
});
