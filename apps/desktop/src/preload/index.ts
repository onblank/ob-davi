import { contextBridge, ipcRenderer } from 'electron';
import type { ProjectSession } from '@obdavi/contracts';

const api = {
  getVersion: (): Promise<string> => ipcRenderer.invoke('app:get-version'),
  createProject: (): Promise<ProjectSession | null> => ipcRenderer.invoke('project:create'),
  openProject: (): Promise<ProjectSession | null> => ipcRenderer.invoke('project:open'),
};

contextBridge.exposeInMainWorld('obDavi', api);

export type ObDaviPreloadApi = typeof api;
