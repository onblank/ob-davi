import type { ProjectMetadata } from '@obdavi/domain';

export interface ProjectStore {
  create(path: string, name: string): Promise<ProjectMetadata>;
  open(path: string): Promise<ProjectMetadata>;
  close(): Promise<void>;
  migrate(): Promise<void>;
  getMetadata(): Promise<ProjectMetadata | null>;
}

export interface ProjectSession {
  readonly path: string;
  readonly project: ProjectMetadata;
}
