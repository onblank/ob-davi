import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import {
  CreateProject,
  ImportDelimitedText,
  ImportTabularFile,
  OpenProject,
} from '@obdavi/application';
import type { ProjectSession } from '@obdavi/contracts';
import { DelimitedTextImporter, LocalTabularImporterRegistry } from '@obdavi/importers';
import { DuckDbProjectStore } from '@obdavi/project-duckdb';
import { SqliteLocalState } from '@obdavi/db-sqlite';
import { z } from 'zod';

const projectStore = new DuckDbProjectStore(
  app.isPackaged
    ? join(process.resourcesPath, 'project-migrations')
    : resolve(app.getAppPath(), '../../packages/project-duckdb/migrations'),
);
let localState: SqliteLocalState | null = null;
const projectIdSchema = z.string().uuid();
const importIdSchema = z.string().uuid();
const importSelectionSchema = z.object({
  importId: importIdSchema,
  fieldTypes: z.record(
    z.string().regex(/^column_\d{3}$/u),
    z.enum([
      'string',
      'integer',
      'decimal',
      'boolean',
      'date',
      'time',
      'datetime',
      'duration',
      'json',
    ]),
  ),
});
const previewOptionsSchema = z.object({
  importId: importIdSchema,
  delimiter: z.enum([',', '\t', ';', '|']),
  hasHeader: z.boolean(),
  encoding: z.enum(['utf-8', 'windows-1252']),
});
const tabularPreviewOptionsSchema = z.object({
  importId: importIdSchema,
  externalKey: z.string().min(1).max(2048),
  hasHeader: z.boolean().optional(),
});
const tabularImportSelectionSchema = z.object({
  importId: importIdSchema,
  confirmMediumConfidence: z.boolean().default(false),
  fieldTypes: z.record(
    z.string().regex(/^column_\d{3}$/u),
    z.enum([
      'string',
      'integer',
      'decimal',
      'boolean',
      'date',
      'time',
      'datetime',
      'duration',
      'json',
    ]),
  ),
});
const pendingImports = new Map<
  string,
  {
    projectId: string;
    path: string;
    preview: Awaited<ReturnType<DelimitedTextImporter['preview']>>;
    abortController?: AbortController;
  }
>();
const pendingTabularImports = new Map<
  string,
  {
    projectId: string;
    path: string;
    objects: Awaited<ReturnType<ImportTabularFile['discover']>>;
    preview?: Awaited<ReturnType<ImportTabularFile['preview']>>;
    abortController?: AbortController;
  }
>();

function ensureProjectExtension(filePath: string): string {
  const extension = extname(filePath);
  if (!extension) return `${filePath}.obdavi`;
  if (extension.toLowerCase() !== '.obdavi')
    throw new Error('OB-DaVi projects must use the .obdavi file extension.');
  return filePath;
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: '#F7F8FC',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}

app.whenReady().then(async () => {
  const localMigrationsDirectory = app.isPackaged
    ? join(process.resourcesPath, 'local-migrations')
    : resolve(app.getAppPath(), '../../packages/db-sqlite/migrations');
  localState = new SqliteLocalState(
    join(app.getPath('userData'), 'obdavi-local.sqlite'),
    localMigrationsDirectory,
  );
  await localState.open();

  const createProjectUseCase = new CreateProject(projectStore, localState);
  const openProjectUseCase = new OpenProject(projectStore, localState);
  const importDelimitedUseCase = new ImportDelimitedText(
    projectStore,
    new DelimitedTextImporter(),
    localState,
  );
  const importTabularUseCase = new ImportTabularFile(
    projectStore,
    new LocalTabularImporterRegistry(),
    localState,
  );

  ipcMain.handle('app:get-version', () => app.getVersion());
  ipcMain.handle('project:create', async (): Promise<ProjectSession | null> => {
    const result = await dialog.showSaveDialog({
      title: 'Create OB-DaVi project',
      defaultPath: 'analysis.obdavi',
      filters: [{ name: 'OB-DaVi Project', extensions: ['obdavi'] }],
    });
    if (result.canceled || !result.filePath) return null;
    const path = ensureProjectExtension(result.filePath);
    const name = basename(path, extname(path)).trim() || 'Untitled project';
    const projectResult = await createProjectUseCase.execute(path, name);
    return {
      path,
      project: projectResult.project,
      recentWarning: projectResult.recentWarning,
    };
  });
  ipcMain.handle('project:open', async (): Promise<ProjectSession | null> => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'OB-DaVi Project', extensions: ['obdavi'] }],
    });
    const path = result.filePaths[0];
    if (result.canceled || !path) return null;
    const resultForProject = await openProjectUseCase.execute(path);
    return {
      path,
      project: resultForProject.project,
      recentWarning: resultForProject.recentWarning,
    };
  });
  ipcMain.handle('project:list-recent', () => requireLocalState().list());
  ipcMain.handle('project:remove-recent', async (_event, projectId: unknown) => {
    const parsedProjectId = projectIdSchema.parse(projectId);
    await requireLocalState().remove(parsedProjectId);
  });
  ipcMain.handle('project:open-recent', async (_event, projectId: unknown) => {
    const parsedProjectId = projectIdSchema.parse(projectId);
    const recents = requireLocalState();
    const recentPath = await recents.findPath(parsedProjectId);
    if (!recentPath) return null;

    let path = recentPath;
    try {
      const fileInfo = await stat(recentPath);
      if (!fileInfo.isFile()) throw new Error('Recent project path is not a file.');
    } catch {
      const selection = await dialog.showOpenDialog({
        title: 'Locate moved OB-DaVi project',
        properties: ['openFile'],
        filters: [{ name: 'OB-DaVi Project', extensions: ['obdavi'] }],
      });
      if (selection.canceled || !selection.filePaths[0]) return null;
      path = selection.filePaths[0];
    }

    const resultForProject = await openProjectUseCase.execute(path, parsedProjectId);
    return {
      path,
      project: resultForProject.project,
      recentWarning: resultForProject.recentWarning,
    };
  });
  ipcMain.handle('dataset:list-imported', () => projectStore.listImportedDatasets());
  ipcMain.handle('source:begin-delimited-import', async () => {
    const project = await projectStore.getMetadata();
    if (!project) throw new Error('Create or open a project before importing data.');
    const selection = await dialog.showOpenDialog({
      title: 'Choose a CSV or TSV file',
      properties: ['openFile'],
      filters: [{ name: 'Delimited text', extensions: ['csv', 'tsv'] }],
    });
    const path = selection.filePaths[0];
    if (selection.canceled || !path) return null;
    const preview = await importDelimitedUseCase.preview(path);
    const importId = randomUUID();
    pendingImports.set(importId, { projectId: project.id, path, preview });
    return { importId, preview };
  });
  ipcMain.handle('source:update-delimited-preview', async (_event, input: unknown) => {
    const { importId, delimiter, hasHeader, encoding } = previewOptionsSchema.parse(input);
    const pending = pendingImports.get(importId);
    if (!pending) throw new Error('This import preview has expired. Select the source file again.');
    const activeProject = await projectStore.getMetadata();
    if (!activeProject || activeProject.id !== pending.projectId)
      throw new Error('The active project changed. Select the source file again.');
    const preview = await importDelimitedUseCase.preview(pending.path, {
      delimiter,
      hasHeader,
      encoding,
    });
    pending.preview = preview;
    return { importId, preview };
  });
  ipcMain.handle('source:commit-delimited-import', async (_event, input: unknown) => {
    const { importId, fieldTypes } = importSelectionSchema.parse(input);
    const pending = pendingImports.get(importId);
    if (!pending) throw new Error('This import preview has expired. Select the source file again.');
    if (pending.abortController) throw new Error('This import is already running.');
    const abortController = new AbortController();
    pending.abortController = abortController;
    try {
      const result = await importDelimitedUseCase.execute(
        pending.projectId,
        pending.path,
        pending.preview,
        fieldTypes,
        abortController.signal,
      );
      pendingImports.delete(importId);
      return result;
    } catch (error) {
      if (abortController.signal.aborted) {
        pendingImports.delete(importId);
        throw new Error('Import cancelled. No data was committed.');
      }
      throw error;
    } finally {
      if (pending.abortController === abortController) delete pending.abortController;
    }
  });
  ipcMain.handle('source:cancel-delimited-import', (_event, importId: unknown) => {
    const parsedImportId = importIdSchema.parse(importId);
    const pending = pendingImports.get(parsedImportId);
    pending?.abortController?.abort();
    pendingImports.delete(parsedImportId);
  });
  ipcMain.handle('source:begin-tabular-import', async () => {
    const project = await projectStore.getMetadata();
    if (!project) throw new Error('Create or open a project before importing data.');
    const selection = await dialog.showOpenDialog({
      title: 'Choose a tabular data file',
      properties: ['openFile'],
      filters: [
        {
          name: 'Supported data files',
          extensions: [
            'xlsx',
            'xls',
            'xlsm',
            'xlsb',
            'ods',
            'json',
            'jsonl',
            'ndjson',
            'parquet',
            'pq',
            'arrow',
            'feather',
            'ipc',
            'sqlite',
            'sqlite3',
            'db',
            'db3',
            'duckdb',
            'ddb',
            'obdavi',
            'pdf',
          ],
        },
      ],
    });
    const path = selection.filePaths[0];
    if (selection.canceled || !path) return null;
    const objects = await importTabularUseCase.discover(path);
    const importId = randomUUID();
    pendingTabularImports.set(importId, { projectId: project.id, path, objects });
    return { importId, fileName: basename(path, extname(path)), objects };
  });
  ipcMain.handle('source:preview-tabular-object', async (_event, input: unknown) => {
    const { importId, externalKey, hasHeader } = tabularPreviewOptionsSchema.parse(input);
    const pending = pendingTabularImports.get(importId);
    if (!pending) throw new Error('This import preview has expired. Select the source file again.');
    if (pending.abortController) throw new Error('This import is already running.');
    const object = pending.objects.find((candidate) => candidate.externalKey === externalKey);
    if (!object) throw new Error('The selected source object is no longer available.');
    const activeProject = await projectStore.getMetadata();
    if (!activeProject || activeProject.id !== pending.projectId)
      throw new Error('The active project changed. Select the source file again.');
    const preview = await importTabularUseCase.preview(
      pending.path,
      object,
      hasHeader === undefined ? undefined : { hasHeader },
    );
    pending.preview = preview;
    return preview;
  });
  ipcMain.handle('source:commit-tabular-import', async (_event, input: unknown) => {
    const { importId, fieldTypes, confirmMediumConfidence } =
      tabularImportSelectionSchema.parse(input);
    const pending = pendingTabularImports.get(importId);
    if (!pending?.preview) throw new Error('Preview a source object before importing it.');
    if (pending.abortController) throw new Error('This import is already running.');
    const abortController = new AbortController();
    pending.abortController = abortController;
    try {
      const result = await importTabularUseCase.execute(
        pending.projectId,
        pending.path,
        pending.preview,
        fieldTypes,
        abortController.signal,
        confirmMediumConfidence,
      );
      pendingTabularImports.delete(importId);
      return result;
    } catch (error) {
      if (abortController.signal.aborted) {
        pendingTabularImports.delete(importId);
        throw new Error('Import cancelled. No data was committed.');
      }
      throw error;
    } finally {
      if (pending.abortController === abortController) delete pending.abortController;
    }
  });
  ipcMain.handle('source:cancel-tabular-import', (_event, importId: unknown) => {
    const parsedImportId = importIdSchema.parse(importId);
    const pending = pendingTabularImports.get(parsedImportId);
    pending?.abortController?.abort();
    pendingTabularImports.delete(parsedImportId);
  });

  createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('before-quit', () => {
  void projectStore.close();
  void localState?.close();
});

function requireLocalState(): SqliteLocalState {
  if (!localState) throw new Error('Local application data is not ready.');
  return localState;
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
