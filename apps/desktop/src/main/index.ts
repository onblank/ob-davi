import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { basename, extname, join, resolve } from 'node:path';
import { CreateProject, OpenProject } from '@obdavi/application';
import type { ProjectSession } from '@obdavi/contracts';
import { DuckDbProjectStore } from '@obdavi/project-duckdb';

const projectStore = new DuckDbProjectStore(
  app.isPackaged
    ? join(process.resourcesPath, 'project-migrations')
    : resolve(app.getAppPath(), '../../packages/project-duckdb/migrations'),
);
const createProjectUseCase = new CreateProject(projectStore);
const openProjectUseCase = new OpenProject(projectStore);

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

app.whenReady().then(() => {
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
    return { path, project: await createProjectUseCase.execute(path, name) };
  });
  ipcMain.handle('project:open', async (): Promise<ProjectSession | null> => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'OB-DaVi Project', extensions: ['obdavi'] }],
    });
    const path = result.filePaths[0];
    if (result.canceled || !path) return null;
    return { path, project: await openProjectUseCase.execute(path) };
  });

  createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('before-quit', () => {
  void projectStore.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
