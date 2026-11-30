import { DuckDBInstance } from '@duckdb/node-api';
import { DelimitedTextImporter, JsonImporter } from '@obdavi/importers';
import { afterEach, describe, expect, it } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDbProjectStore } from './index.js';

const migrationsDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));
const temporaryDirectories: string[] = [];
const stores: DuckDbProjectStore[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'obdavi-project-'));
  temporaryDirectories.push(directory);
  return directory;
}

function createStore(migrationPath = migrationsDirectory): DuckDbProjectStore {
  const store = new DuckDbProjectStore(migrationPath);
  stores.push(store);
  return store;
}

async function getMigrationCount(filePath: string): Promise<number> {
  const instance = await DuckDBInstance.create(filePath, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const result = await connection.runAndReadAll(
      'SELECT COUNT(*)::INTEGER FROM obdavi_meta.migrations',
    );
    return Number(result.getRowsJS()[0]?.[0] ?? 0);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function getTableCount(filePath: string, tableName: string): Promise<number> {
  const instance = await DuckDBInstance.create(filePath, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const result = await connection.runAndReadAll(
      'SELECT COUNT(*)::INTEGER FROM information_schema.tables WHERE table_schema = ? AND table_name = ?',
      ['obdavi_meta', tableName],
    );
    return Number(result.getRowsJS()[0]?.[0] ?? 0);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function getSchemaTableCount(filePath: string, schema: string): Promise<number> {
  const instance = await DuckDBInstance.create(filePath, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const result = await connection.runAndReadAll(
      'SELECT COUNT(*)::INTEGER FROM information_schema.tables WHERE table_schema = ?',
      [schema],
    );
    return Number(result.getRowsJS()[0]?.[0] ?? 0);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('DuckDbProjectStore', () => {
  it('creates a portable project, applies every migration, and reopens it with the same identity', async () => {
    const directory = await createTemporaryDirectory();
    const filePath = join(directory, 'sales.obdavi');
    const creator = createStore();
    const created = await creator.create(filePath, '  Sales  ');
    await creator.close();

    expect(created.name).toBe('Sales');
    expect(created.formatVersion).toBe(1);
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(await getMigrationCount(filePath)).toBe(11);

    const reopened = await createStore().open(filePath);
    expect(reopened).toEqual(created);
  });

  it('reopens a copied project under a different profile with its portable identity intact', async () => {
    const directory = await createTemporaryDirectory();
    const originalPath = join(directory, 'profile-one', 'sales.obdavi');
    const copiedPath = join(directory, 'profile-two', 'sales.obdavi');
    await mkdir(join(directory, 'profile-one'));
    await mkdir(join(directory, 'profile-two'));
    const creator = createStore();
    const created = await creator.create(originalPath, 'Sales');
    await creator.close();
    await cp(originalPath, copiedPath);

    const otherProfile = createStore();
    expect(await otherProfile.open(copiedPath, created.id)).toEqual(created);
    await expect(
      otherProfile.open(copiedPath, 'c7076c62-b5a8-48a0-9296-9650760bc5bd'),
    ).rejects.toThrow(/different project/iu);
    expect(await otherProfile.getMetadata()).toEqual(created);
  });

  it('commits a typed delimited snapshot atomically and lists it after reopening', async () => {
    const directory = await createTemporaryDirectory();
    const projectPath = join(directory, 'sales.obdavi');
    const sourcePath = join(directory, 'orders.csv');
    await writeFile(sourcePath, 'Product,Quantity\nTea,2\nCoffee,5\n');
    const store = createStore();
    await store.create(projectPath, 'Sales');
    const importer = new DelimitedTextImporter();
    const preview = await importer.preview(sourcePath);

    const imported = await store.importDelimitedFile(
      preview,
      { column_001: 'string', column_002: 'integer' },
      importer.streamRows(sourcePath, {
        delimiter: preview.delimiter,
        hasHeader: preview.hasHeader,
        columnCount: preview.columns.length,
        fileSize: preview.fileSize,
        modifiedAt: preview.modifiedAt,
        encoding: preview.encoding,
      }),
    );
    expect(imported.rowCount).toBe(2);
    expect(imported.fields.map((field) => field.dataType)).toEqual(['string', 'integer']);
    await rm(sourcePath);
    await store.close();

    const reopened = createStore();
    await reopened.open(projectPath);
    expect(await reopened.listImportedDatasets()).toMatchObject([
      {
        datasetId: imported.datasetId,
        sourceId: imported.sourceId,
        name: 'orders',
        rowCount: 2,
        fields: [
          { displayName: 'Product', dataType: 'string' },
          { displayName: 'Quantity', dataType: 'integer' },
        ],
      },
    ]);
    await reopened.close();
    const storedProject = await DuckDBInstance.create(projectPath, { access_mode: 'READ_ONLY' });
    const connection = await storedProject.connect();
    try {
      const relationName = `data_${imported.datasetId.replaceAll('-', '')}`;
      const rows = await connection.runAndReadAll(
        `SELECT column_001, column_002 FROM obdavi_data."${relationName}" ORDER BY column_002`,
      );
      expect(rows.getRowsJS()).toEqual([
        ['Tea', 2n],
        ['Coffee', 5n],
      ]);
    } finally {
      connection.closeSync();
      storedProject.closeSync();
    }
  });

  it('commits a selected JSON object as a portable typed snapshot', async () => {
    const directory = await createTemporaryDirectory();
    const projectPath = join(directory, 'json-project.obdavi');
    const sourcePath = join(directory, 'orders.json');
    await writeFile(sourcePath, JSON.stringify({ orders: [{ item: 'Tea', quantity: 2 }] }));
    const store = createStore();
    await store.create(projectPath, 'JSON Import');
    const importer = new JsonImporter();
    const [object] = await importer.discoverObjects(sourcePath);
    const preview = await importer.previewObject(sourcePath, object!);
    const imported = await store.importTabularFile(
      preview,
      { column_001: 'string', column_002: 'integer' },
      importer.streamRows(sourcePath, preview),
    );
    expect(imported.name).toBe('orders');
    expect(imported.rowCount).toBe(1);
    await store.close();

    const instance = await DuckDBInstance.create(projectPath, { access_mode: 'READ_ONLY' });
    const connection = await instance.connect();
    try {
      const source = await connection.runAndReadAll(
        `SELECT s.adapter_kind::VARCHAR, o.external_key, o.object_kind::VARCHAR, d.name
         FROM obdavi_model.sources s
         JOIN obdavi_model.source_objects o ON o.source_id = s.id
         JOIN obdavi_model.datasets d ON d.source_object_id = o.id`,
      );
      expect(source.getRowsJS()).toEqual([['json', '$.orders', 'json_table', 'orders']]);
      const relation = `data_${imported.datasetId.replaceAll('-', '')}`;
      const rows = await connection.runAndReadAll(
        `SELECT column_001, column_002 FROM obdavi_data."${relation}"`,
      );
      expect(rows.getRowsJS()).toEqual([['Tea', 2n]]);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  });

  it('rolls back an import when selected types cannot represent source values', async () => {
    const directory = await createTemporaryDirectory();
    const projectPath = join(directory, 'invalid-import.obdavi');
    const store = createStore();
    await store.create(projectPath, 'Invalid Import');
    const preview = {
      displayName: 'invalid',
      fileSize: 8,
      modifiedAt: 1,
      encoding: 'utf-8',
      encodingFallback: false,
      delimiter: ',',
      hasHeader: true,
      columns: [
        {
          physicalName: 'column_001',
          displayName: 'Count',
          inferredType: 'integer',
          confidence: 1,
          nullable: false,
        },
      ],
      rows: [['not-a-number']],
      truncated: false,
    } as const;
    async function* rows() {
      yield ['not-a-number'] as const;
    }

    await expect(
      store.importDelimitedFile(preview, { column_001: 'integer' }, rows()),
    ).rejects.toThrow(/cannot be converted/iu);
    expect(await store.listImportedDatasets()).toEqual([]);
  });

  it('rolls back raw tables and metadata when an import is cancelled while streaming', async () => {
    const directory = await createTemporaryDirectory();
    const projectPath = join(directory, 'cancelled-import.obdavi');
    const store = createStore();
    await store.create(projectPath, 'Cancelled Import');
    const preview = {
      displayName: 'cancelled',
      fileSize: 8,
      modifiedAt: 1,
      encoding: 'utf-8',
      encodingFallback: false,
      delimiter: ',',
      hasHeader: true,
      columns: [
        {
          physicalName: 'column_001',
          displayName: 'Name',
          inferredType: 'string',
          confidence: 1,
          nullable: false,
        },
      ],
      rows: [['First']],
      truncated: false,
    } as const;
    const controller = new AbortController();
    async function* rows() {
      yield ['First'] as const;
      controller.abort();
      yield ['Second'] as const;
    }

    await expect(
      store.importDelimitedFile(preview, { column_001: 'string' }, rows(), controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await store.listImportedDatasets()).toEqual([]);
    await store.close();
    expect(await getSchemaTableCount(projectPath, 'obdavi_raw')).toBe(0);
  });

  it('upgrades a valid existing project by applying only missing migrations', async () => {
    const directory = await createTemporaryDirectory();
    const filePath = join(directory, 'existing.obdavi');
    const oldMigrationsDirectory = join(directory, 'old-migrations');
    await mkdir(oldMigrationsDirectory);
    for (const name of ['001_initials.sql', '002_functions.sql', '003_project.sql']) {
      await cp(join(migrationsDirectory, name), join(oldMigrationsDirectory, name));
    }

    const creator = createStore(oldMigrationsDirectory);
    const created = await creator.create(filePath, 'Existing');
    await creator.close();
    expect(await getMigrationCount(filePath)).toBe(3);

    const reopened = await createStore().open(filePath);
    expect(reopened).toEqual(created);
    expect(await getMigrationCount(filePath)).toBe(11);
  });

  it('rejects damaged input without changing it or closing the current project', async () => {
    const directory = await createTemporaryDirectory();
    const validPath = join(directory, 'valid.obdavi');
    const invalidPath = join(directory, 'damaged.obdavi');
    const activeStore = createStore();
    const activeProject = await activeStore.create(validPath, 'Valid');
    const damagedBytes = Buffer.from('not a DuckDB project');
    await writeFile(invalidPath, damagedBytes);

    await expect(activeStore.open(invalidPath)).rejects.toThrow();
    expect(await readFile(invalidPath)).toEqual(damagedBytes);
    expect(await activeStore.getMetadata()).toEqual(activeProject);
  });

  it('rolls back a failed migration and keeps the previously active project usable', async () => {
    const directory = await createTemporaryDirectory();
    const activePath = join(directory, 'active.obdavi');
    const candidatePath = join(directory, 'candidate.obdavi');
    const failingMigrationsDirectory = join(directory, 'failing-migrations');
    await mkdir(failingMigrationsDirectory);
    for (const filename of await readdir(migrationsDirectory)) {
      if (filename.endsWith('.sql'))
        await cp(join(migrationsDirectory, filename), join(failingMigrationsDirectory, filename));
    }
    await writeFile(
      join(failingMigrationsDirectory, '012_broken.sql'),
      'CREATE TABLE obdavi_meta.should_rollback (id INTEGER); INVALID SQL;',
    );

    const activeStore = createStore();
    const activeProject = await activeStore.create(activePath, 'Active');
    const candidateCreator = createStore();
    await candidateCreator.create(candidatePath, 'Candidate');
    await candidateCreator.close();

    await expect(
      new DuckDbProjectStore(failingMigrationsDirectory).open(candidatePath),
    ).rejects.toThrow(/migration 12/iu);
    expect(await getMigrationCount(candidatePath)).toBe(11);
    expect(await getTableCount(candidatePath, 'should_rollback')).toBe(0);
    expect(await activeStore.getMetadata()).toEqual(activeProject);
  });

  it('refuses a project format from a newer app without migrating it', async () => {
    const directory = await createTemporaryDirectory();
    const filePath = join(directory, 'future.obdavi');
    const creator = createStore();
    await creator.create(filePath, 'Future');
    await creator.close();

    const instance = await DuckDBInstance.create(filePath);
    const connection = await instance.connect();
    await connection.run('UPDATE obdavi_meta.project SET format_version = 2');
    connection.closeSync();
    instance.closeSync();

    await expect(createStore().open(filePath)).rejects.toThrow(/newer than this app supports/iu);
    expect(await getMigrationCount(filePath)).toBe(11);
  });

  it('does not overwrite an existing file when project creation is cancelled by a path collision', async () => {
    const directory = await createTemporaryDirectory();
    const filePath = join(directory, 'existing.obdavi');
    const originalBytes = Buffer.from('keep this file');
    await writeFile(filePath, originalBytes);

    await expect(createStore().create(filePath, 'Replacement')).rejects.toThrow();
    expect(await readFile(filePath)).toEqual(originalBytes);
  });
});
