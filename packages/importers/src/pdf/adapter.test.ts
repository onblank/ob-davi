import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PdfTableImporter } from './adapter.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('PdfTableImporter', () => {
  it('extracts and streams a high-confidence text table with a preview', async () => {
    const path = await createPdf('orders.pdf', [
      { x: 50, y: 700, text: 'Product' },
      { x: 200, y: 700, text: 'Quantity' },
      { x: 50, y: 680, text: 'Tea' },
      { x: 200, y: 680, text: '3' },
      { x: 50, y: 660, text: 'Coffee' },
      { x: 200, y: 660, text: '8' },
    ]);

    const importer = new PdfTableImporter();
    const [object] = await importer.discoverObjects(path);
    expect(object?.kind).toBe('pdf_table');
    expect(object?.metadata?.confidenceLevel).toBe('high');

    const preview = await importer.previewObject(path, object!);
    expect(preview.columns.map((column) => column.displayName)).toEqual(['Product', 'Quantity']);
    expect(preview.columns.map((column) => column.inferredType)).toEqual(['string', 'integer']);
    expect(preview.rows).toEqual([
      ['Tea', '3'],
      ['Coffee', '8'],
    ]);
    expect(await Array.fromAsync(importer.streamRows(path, preview))).toEqual(preview.rows);
  });

  it('marks a text table with drifting columns as medium confidence', async () => {
    const path = await createPdf('drifting-columns.pdf', [
      { x: 50, y: 700, text: 'Product' },
      { x: 200, y: 700, text: 'Quantity' },
      { x: 70, y: 680, text: 'Tea' },
      { x: 180, y: 680, text: '3' },
      { x: 30, y: 660, text: 'Coffee' },
      { x: 220, y: 660, text: '8' },
      { x: 70, y: 640, text: 'Water' },
      { x: 180, y: 640, text: '2' },
    ]);

    const [object] = await new PdfTableImporter().discoverObjects(path);
    expect(object?.metadata?.confidenceLevel).toBe('medium');
  });

  it('rejects image-only PDFs with the explicit no-OCR message', async () => {
    const path = await createPdf('scan.pdf', []);
    const importer = new PdfTableImporter();
    await expect(importer.discoverObjects(path)).rejects.toThrow(/Scanned documents require OCR/u);
  });
});

async function createPdf(
  name: string,
  cells: readonly { readonly x: number; readonly y: number; readonly text: string }[],
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'obdavi-pdf-'));
  directories.push(directory);
  const path = join(directory, name);
  const content = cells
    .map(({ x, y, text }) => `BT /F1 10 Tf ${x} ${y} Td (${escapePdfText(text)}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  await writeFile(path, pdf);
  return path;
}

function escapePdfText(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}
