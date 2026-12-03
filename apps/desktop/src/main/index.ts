import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { CreateProject, OpenProject } from '@obdavi/application';
import type { ProjectSession } from '@obdavi/contracts';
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
