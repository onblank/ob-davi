import type { FieldDataType } from '@obdavi/domain';

export interface AdapterCapabilities {
  multiObject: boolean;
  refresh: boolean;
  preview: boolean;
  requiresCredentials: boolean;
  mayUseNetwork: boolean;
}

export interface SourceObjectDescriptor {
  externalKey: string;
  displayName: string;
  kind: string;
  ordinal: number;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface PreviewTable {
  columns: string[];
  rows: ReadonlyArray<ReadonlyArray<unknown>>;
  truncated: boolean;
}

export interface DelimitedTextColumn {
  readonly physicalName: string;
  readonly displayName: string;
  readonly inferredType: FieldDataType;
  readonly confidence: number;
  readonly nullable: boolean;
}

export interface DelimitedTextPreview {
  readonly displayName: string;
  readonly fileSize: number;
  readonly modifiedAt: number;
  readonly encoding: 'utf-8' | 'windows-1252';
  readonly encodingFallback: boolean;
  readonly delimiter: ',' | '\t' | ';' | '|';
  readonly hasHeader: boolean;
  readonly columns: readonly DelimitedTextColumn[];
  readonly rows: ReadonlyArray<ReadonlyArray<string | null>>;
  readonly truncated: boolean;
}

export interface ImportedDataset {
  readonly datasetId: string;
  readonly sourceId: string;
  readonly name: string;
  readonly rowCount: number;
  readonly fields: readonly ImportedDatasetField[];
}

export interface ImportedDatasetField {
  readonly physicalName: string;
  readonly displayName: string;
  readonly dataType: FieldDataType;
  readonly confidence: number;
  readonly nullable: boolean;
}

export interface DelimitedTextImporter {
  preview(
    filePath: string,
    options?: {
      readonly delimiter?: ',' | '\t' | ';' | '|';
      readonly hasHeader?: boolean;
      readonly encoding?: 'utf-8' | 'windows-1252';
    },
  ): Promise<DelimitedTextPreview>;
  streamRows(
    filePath: string,
    options: {
      readonly delimiter: ',' | '\t' | ';' | '|';
      readonly hasHeader: boolean;
      readonly columnCount: number;
      readonly fileSize: number;
      readonly modifiedAt: number;
      readonly encoding: 'utf-8' | 'windows-1252';
      readonly signal?: AbortSignal;
    },
  ): AsyncIterable<readonly (string | null)[]>;
}

export interface SourceAdapter<TLocator = unknown> {
  readonly id: string;
  readonly capabilities: AdapterCapabilities;
  probe(locator: TLocator, signal?: AbortSignal): Promise<void>;
  discoverObjects(locator: TLocator, signal?: AbortSignal): Promise<SourceObjectDescriptor[]>;
  previewObject(
    locator: TLocator,
    object: SourceObjectDescriptor,
    signal?: AbortSignal,
  ): Promise<PreviewTable>;
}
