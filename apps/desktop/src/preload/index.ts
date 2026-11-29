import { contextBridge, ipcRenderer } from 'electron';
import type { ProjectSession, RecentProject } from '@obdavi/contracts';

const api = {
  getVersion: (): Promise<string> => ipcRenderer.invoke('app:get-version'),
  createProject: (): Promise<ProjectSession | null> => ipcRenderer.invoke('project:create'),
  openProject: (): Promise<ProjectSession | null> => ipcRenderer.invoke('project:open'),
  getRecentProjects: (): Promise<RecentProject[]> => ipcRenderer.invoke('project:list-recent'),
  openRecentProject: (projectId: string): Promise<ProjectSession | null> =>
    ipcRenderer.invoke('project:open-recent', projectId),
  removeRecentProject: (projectId: string): Promise<void> =>
    ipcRenderer.invoke('project:remove-recent', projectId),
};

contextBridge.exposeInMainWorld('obDavi', api);

export type ObDaviPreloadApi = typeof api;
