import type {
  DelimitedTextImporter,
  DelimitedTextPreview,
  ProjectRecentsStore,
  ProjectStore,
  SourceObjectDescriptor,
  SourceRelinksStore,
  TabularFileImporter,
  TabularFileImporters,
  TabularFilePreview,
} from '@obdavi/contracts';
import type { FieldDataType } from '@obdavi/domain';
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

export class ImportDelimitedText {
  constructor(
    private readonly projects: ProjectStore,
    private readonly importer: DelimitedTextImporter,
    private readonly sourceRelinks: SourceRelinksStore,
  ) {}

  async preview(
    filePath: string,
    options?: Parameters<DelimitedTextImporter['preview']>[1],
  ): Promise<DelimitedTextPreview> {
    return this.importer.preview(filePath, options);
  }

  async execute(
    projectId: string,
    filePath: string,
    preview: DelimitedTextPreview,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    signal?: AbortSignal,
  ) {
    const activeProject = await this.projects.getMetadata();
    if (!activeProject || activeProject.id !== projectId)
      throw new Error('The active project changed. Reopen the import preview and try again.');

    const dataset = await this.projects.importDelimitedFile(
      preview,
      fieldTypes,
      this.importer.streamRows(filePath, {
        delimiter: preview.delimiter,
        hasHeader: preview.hasHeader,
        columnCount: preview.columns.length,
        fileSize: preview.fileSize,
        modifiedAt: preview.modifiedAt,
        encoding: preview.encoding,
        ...(signal ? { signal } : {}),
      }),
      signal,
    );
    let relinkWarning: string | null = null;
    try {
      await this.sourceRelinks.recordSourceRelink(
        projectId,
        dataset.sourceId,
        'delimited_text',
        filePath,
      );
    } catch (error) {
      relinkWarning =
        error instanceof Error ? error.message : 'Could not save the local source location.';
    }
    return { dataset, relinkWarning };
  }
}

export class ImportTabularFile {
  constructor(
    private readonly projects: ProjectStore,
    private readonly importers: TabularFileImporters,
    private readonly sourceRelinks: SourceRelinksStore,
  ) {}

  discover(filePath: string, signal?: AbortSignal): Promise<SourceObjectDescriptor[]> {
    return this.importers.forPath(filePath).discoverObjects(filePath, signal);
  }

  preview(
    filePath: string,
    object: SourceObjectDescriptor,
    options?: { readonly hasHeader?: boolean },
    signal?: AbortSignal,
  ): Promise<TabularFilePreview> {
    return this.importers.forPath(filePath).previewObject(filePath, object, options, signal);
  }

  async execute(
    projectId: string,
    filePath: string,
    preview: TabularFilePreview,
    fieldTypes: Readonly<Record<string, FieldDataType>>,
    signal?: AbortSignal,
    mediumConfidenceConfirmed = false,
  ) {
    assertTabularImportConfidence(preview, mediumConfidenceConfirmed);
    const activeProject = await this.projects.getMetadata();
    if (!activeProject || activeProject.id !== projectId)
      throw new Error('The active project changed. Reopen the import preview and try again.');
    const importer: TabularFileImporter = this.importers.forPath(filePath);
    if (importer.adapterKind !== preview.adapterKind)
      throw new Error('The source format changed after preview. Preview the file again.');
    const dataset = await this.projects.importTabularFile(
      preview,
      fieldTypes,
      importer.streamRows(filePath, preview, signal),
      signal,
    );
    let relinkWarning: string | null = null;
    try {
      await this.sourceRelinks.recordSourceRelink(
        projectId,
        dataset.sourceId,
        preview.adapterKind,
        filePath,
      );
    } catch (error) {
      relinkWarning =
        error instanceof Error ? error.message : 'Could not save the local source location.';
    }
    return { dataset, relinkWarning };
  }
}

export function assertTabularImportConfidence(
  preview: TabularFilePreview,
  mediumConfidenceConfirmed: boolean,
): void {
  const confidenceLevel = preview.object.metadata?.confidenceLevel;
  if (confidenceLevel === 'low') throw new Error('Low-confidence PDF tables cannot be imported.');
  if (confidenceLevel === 'medium' && !mediumConfidenceConfirmed)
    throw new Error('Review and confirm this medium-confidence PDF table before importing.');
}
