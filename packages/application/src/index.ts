import type { ProjectRecentsStore, ProjectStore } from '@obdavi/contracts';
import { normalizeProjectName } from '@obdavi/domain';

export class CreateProject {
  constructor(
    private readonly projects: ProjectStore,
    private readonly recents: ProjectRecentsStore,
  ) {}

  async execute(path: string, name: string) {
    const project = await this.projects.create(path, normalizeProjectName(name));
    return { project, recentWarning: await this.recordRecent(project, path) };
  }

  private async recordRecent(project: Awaited<ReturnType<ProjectStore['create']>>, path: string) {
    try {
      await this.recents.record(project, path);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'The project could not be added to Recents.';
    }
  }
}

export class OpenProject {
  constructor(
    private readonly projects: ProjectStore,
    private readonly recents: ProjectRecentsStore,
  ) {}

  async execute(path: string, expectedProjectId?: string) {
    if (!path.trim()) throw new Error('Project path cannot be empty.');
    const project = await this.projects.open(path, expectedProjectId);
    let recentWarning: string | null = null;
    try {
      await this.recents.record(project, path);
    } catch (error) {
      recentWarning =
        error instanceof Error ? error.message : 'The project could not be added to Recents.';
    }
    return { project, recentWarning };
  }
}
