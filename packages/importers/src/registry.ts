import type { TabularFileImporter, TabularFileImporters } from '@obdavi/contracts';
import { extname } from 'node:path';
import { ExcelImporter } from './excel/adapter.js';
import { JsonImporter } from './json/adapter.js';

export class LocalTabularImporterRegistry implements TabularFileImporters {
  private readonly importers: readonly TabularFileImporter[] = [
    new ExcelImporter(),
    new JsonImporter(),
  ];

  list(): readonly TabularFileImporter[] {
    return this.importers;
  }

  forPath(filePath: string): TabularFileImporter {
    const extension = extname(filePath).slice(1).toLowerCase();
    const importer = this.importers.find((candidate) => candidate.extensions.includes(extension));
    if (!importer) throw new Error(`No local file importer supports “.${extension}”.`);
    return importer;
  }
}
