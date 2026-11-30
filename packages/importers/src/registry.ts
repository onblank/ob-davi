import type { TabularFileImporter, TabularFileImporters } from '@obdavi/contracts';
import { extname } from 'node:path';
import { ExcelImporter } from './excel/adapter.js';
import { JsonImporter } from './json/adapter.js';
import { ArrowImporter } from './arrow/adapter.js';
import { ParquetImporter } from './parquet/adapter.js';
import { SqliteFileImporter } from './sqlite/adapter.js';
import { DuckDbFileImporter } from './duckdb/adapter.js';
import { PdfTableImporter } from './pdf/adapter.js';

export class LocalTabularImporterRegistry implements TabularFileImporters {
  private readonly importers: readonly TabularFileImporter[] = [
    new ExcelImporter(),
    new JsonImporter(),
    new ParquetImporter(),
    new ArrowImporter(),
    new SqliteFileImporter(),
    new DuckDbFileImporter(),
    new PdfTableImporter(),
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
