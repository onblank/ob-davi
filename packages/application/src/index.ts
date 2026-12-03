import type { ProjectStore } from '@obdavi/contracts';
import { normalizeProjectName } from '@obdavi/domain';

export class CreateProject {
  constructor(private readonly projects: ProjectStore) {}

  execute(path: string, name: string) {
    return this.projects.create(path, normalizeProjectName(name));
  }
}

export class OpenProject {
  constructor(private readonly projects: ProjectStore) {}

  execute(path: string) {
    if (!path.trim()) throw new Error('Project path cannot be empty.');
    return this.projects.open(path);
  }
}
