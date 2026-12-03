import { afterEach, describe, expect, it } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteLocalState } from './index.js';

const migrationsDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));
const temporaryDirectories: string[] = [];
const states: SqliteLocalState[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'obdavi-local-'));
  temporaryDirectories.push(directory);
  return directory;
}

function createState(path: string, migrationPath = migrationsDirectory): SqliteLocalState {
  const state = new SqliteLocalState(path, migrationPath);
  states.push(state);
  return state;
}

afterEach(async () => {
  await Promise.all(states.splice(0).map((state) => state.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('SqliteLocalState', () => {
  it('stores recents and moved project paths locally without deleting project files', async () => {
    const directory = await createTemporaryDirectory();
    const state = createState(join(directory, 'profile', 'obdavi-local.sqlite'));
    const originalPath = join(directory, 'workspace', 'analytics.obdavi');
    const relocatedPath = join(directory, 'relocated', 'analytics.obdavi');
    await mkdir(join(directory, 'workspace'));
    await mkdir(join(directory, 'relocated'));
    await writeFile(originalPath, 'portable project file');
    await writeFile(relocatedPath, 'copied portable project file');
    const project = {
      id: 'a4a257f5-95c5-4f7b-bffe-0f8a0a5d524b',
      name: 'Analytics',
      formatVersion: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    };

    await state.open();
    await state.record(project, originalPath);
    expect(await state.findPath(project.id)).toBe(resolve(originalPath));
    expect(await state.list()).toMatchObject([
      { projectId: project.id, displayName: 'Analytics', isPinned: false },
    ]);

    await state.record(project, relocatedPath);
    expect(await state.findPath(project.id)).toBe(resolve(relocatedPath));
    expect(await state.list()).toHaveLength(1);
    expect((await readFile(originalPath)).toString()).toBe('portable project file');
    expect((await readFile(relocatedPath)).toString()).toBe('copied portable project file');

    await state.remove(project.id);
    expect(await state.list()).toEqual([]);
    expect(await readFile(relocatedPath)).toBeDefined();
  });

  it('keeps recent projects isolated between local profiles', async () => {
    const directory = await createTemporaryDirectory();
    const firstProfile = createState(join(directory, 'profile-one', 'obdavi-local.sqlite'));
    const secondProfile = createState(join(directory, 'profile-two', 'obdavi-local.sqlite'));
    const project = {
      id: 'c3efed8e-ae73-449a-a7b5-c5e05d46c711',
      name: 'Portable copy',
      formatVersion: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    };

    await firstProfile.open();
    await secondProfile.open();
    await firstProfile.record(project, join(directory, 'profile-one', 'project.obdavi'));
    expect(await firstProfile.list()).toHaveLength(1);
    expect(await secondProfile.list()).toEqual([]);

    await secondProfile.record(project, join(directory, 'profile-two', 'project.obdavi'));
    expect(await secondProfile.findPath(project.id)).toBe(
      resolve(directory, 'profile-two', 'project.obdavi'),
    );
    expect(await firstProfile.findPath(project.id)).toBe(
      resolve(directory, 'profile-one', 'project.obdavi'),
    );
  });

  it('upgrades an older local schema using only missing migrations', async () => {
    const directory = await createTemporaryDirectory();
    const oldMigrationsDirectory = join(directory, 'old-migrations');
    const databasePath = join(directory, 'obdavi-local.sqlite');
    await mkdir(oldMigrationsDirectory);
    for (const filename of await readdir(migrationsDirectory)) {
      if (/^00[1-3]_.*\.sql$/u.test(filename))
        await cp(join(migrationsDirectory, filename), join(oldMigrationsDirectory, filename));
    }

    const oldState = createState(databasePath, oldMigrationsDirectory);
    await oldState.open();
    await oldState.close();

    const upgradedState = createState(databasePath);
    await upgradedState.open();
    await upgradedState.record(
      {
        id: '83a2892c-adf3-44c7-a94b-d956306d4dd1',
        name: 'Upgraded',
        formatVersion: 1,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
      join(directory, 'upgraded.obdavi'),
    );
    expect(await upgradedState.list()).toHaveLength(1);
  });
});
