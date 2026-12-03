export interface ProjectMetadata {
  readonly id: string;
  readonly name: string;
  readonly formatVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const MAX_PROJECT_NAME_LENGTH = 120;

export function normalizeProjectName(name: string): string {
  const normalized = name.trim();
  if (!normalized) throw new Error('Project name cannot be empty.');
  if (normalized.length > MAX_PROJECT_NAME_LENGTH)
    throw new Error(`Project name cannot exceed ${MAX_PROJECT_NAME_LENGTH} characters.`);
  if (/[\u0000-\u001f\u007f]/u.test(normalized))
    throw new Error('Project name contains unsupported control characters.');
  return normalized;
}
