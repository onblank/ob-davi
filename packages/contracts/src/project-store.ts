import type { ProjectMetadata } from '@obdavi/domain';

export interface ProjectStore {
  create(path: string, name: string): Promise<ProjectMetadata>;
  open(path: string, expectedProjectId?: string): Promise<ProjectMetadata>;
  close(): Promise<void>;
  migrate(): Promise<void>;
  getMetadata(): Promise<ProjectMetadata | null>;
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

export interface ProjectSession {
  readonly path: string;
  readonly project: ProjectMetadata;
  readonly recentWarning: string | null;
}
