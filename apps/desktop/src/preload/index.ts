import { contextBridge, ipcRenderer } from 'electron';
import type {
  DelimitedTextPreview,
  ImportedDataset,
  ProjectSession,
  RecentProject,
  SourceObjectDescriptor,
  TabularFilePreview,
} from '@obdavi/contracts';
import type { FieldDataType } from '@obdavi/domain';

interface PendingDelimitedImport {
  readonly importId: string;
  readonly preview: DelimitedTextPreview;
}

interface PendingTabularImport {
  readonly importId: string;
  readonly fileName: string;
  readonly objects: readonly SourceObjectDescriptor[];
}

const api = {
  getVersion: (): Promise<string> => ipcRenderer.invoke('app:get-version'),
  createProject: (): Promise<ProjectSession | null> => ipcRenderer.invoke('project:create'),
  openProject: (): Promise<ProjectSession | null> => ipcRenderer.invoke('project:open'),
  getRecentProjects: (): Promise<RecentProject[]> => ipcRenderer.invoke('project:list-recent'),
  openRecentProject: (projectId: string): Promise<ProjectSession | null> =>
    ipcRenderer.invoke('project:open-recent', projectId),
  removeRecentProject: (projectId: string): Promise<void> =>
    ipcRenderer.invoke('project:remove-recent', projectId),
  listImportedDatasets: (): Promise<ImportedDataset[]> =>
    ipcRenderer.invoke('dataset:list-imported'),
  beginDelimitedImport: (): Promise<PendingDelimitedImport | null> =>
    ipcRenderer.invoke('source:begin-delimited-import'),
  updateDelimitedPreview: (
    importId: string,
    delimiter: DelimitedTextPreview['delimiter'],
    hasHeader: boolean,
    encoding: DelimitedTextPreview['encoding'],
  ): Promise<PendingDelimitedImport> =>
    ipcRenderer.invoke('source:update-delimited-preview', {
      importId,
      delimiter,
      hasHeader,
      encoding,
    }),
  commitDelimitedImport: (
    importId: string,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
  ): Promise<{ dataset: ImportedDataset; relinkWarning: string | null }> =>
    ipcRenderer.invoke('source:commit-delimited-import', { importId, fieldTypes }),
  cancelDelimitedImport: (importId: string): Promise<void> =>
    ipcRenderer.invoke('source:cancel-delimited-import', importId),
  beginTabularImport: (): Promise<PendingTabularImport | null> =>
    ipcRenderer.invoke('source:begin-tabular-import'),
  previewTabularObject: (
    importId: string,
    externalKey: string,
    hasHeader?: boolean,
  ): Promise<TabularFilePreview> =>
    ipcRenderer.invoke('source:preview-tabular-object', { importId, externalKey, hasHeader }),
  commitTabularImport: (
    importId: string,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    confirmMediumConfidence?: boolean,
  ): Promise<{ dataset: ImportedDataset; relinkWarning: string | null }> =>
    ipcRenderer.invoke('source:commit-tabular-import', {
      importId,
      fieldTypes,
      confirmMediumConfidence: confirmMediumConfidence ?? false,
    }),
  cancelTabularImport: (importId: string): Promise<void> =>
    ipcRenderer.invoke('source:cancel-tabular-import', importId),
};

contextBridge.exposeInMainWorld('obDavi', api);

export type ObDaviPreloadApi = typeof api;
