import type { FieldDataType, ProjectMetadata, SourceAdapterKind } from '@obdavi/domain';
import type {
  DelimitedTextPreview,
  ImportedDataset,
  TabularFilePreview,
} from './source-adapter.js';

export interface ProjectStore {
  create(path: string, name: string): Promise<ProjectMetadata>;
  open(path: string, expectedProjectId?: string): Promise<ProjectMetadata>;
  close(): Promise<void>;
  migrate(): Promise<void>;
  getMetadata(): Promise<ProjectMetadata | null>;
  importDelimitedFile(
    preview: DelimitedTextPreview,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    rows: AsyncIterable<readonly (string | null)[]>,
    signal?: AbortSignal,
  ): Promise<ImportedDataset>;
  importTabularFile(
    preview: TabularFilePreview,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    rows: AsyncIterable<readonly (string | null)[]>,
    signal?: AbortSignal,
  ): Promise<ImportedDataset>;
  listImportedDatasets(): Promise<ImportedDataset[]>;
}

export interface RecentProject {
  readonly projectId: string;
  readonly displayName: string;
  readonly lastOpenedAt: string;
  readonly isPinned: boolean;
}

export interface ProjectRecentsStore {
  record(project: ProjectMetadata, path: string): Promise<void>;
  list(): Promise<RecentProject[]>;
  findPath(projectId: string): Promise<string | null>;
  remove(projectId: string): Promise<void>;
}

export interface SourceRelinksStore {
  recordSourceRelink(
    projectId: string,
    sourceId: string,
    adapterKind: SourceAdapterKind,
    localLocator: string,
  ): Promise<void>;
}

export interface ProjectSession {
  readonly path: string;
  readonly project: ProjectMetadata;
  readonly recentWarning: string | null;
}
