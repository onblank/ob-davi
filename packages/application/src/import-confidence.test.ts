import { describe, expect, it } from 'vitest';
import type { TabularFilePreview } from '@obdavi/contracts';
import { assertTabularImportConfidence } from './index.js';

function preview(confidenceLevel: 'high' | 'medium' | 'low'): TabularFilePreview {
  return {
    adapterKind: 'pdf',
    displayName: 'table.pdf',
    fileSize: 100,
    modifiedAt: 1,
    object: {
      externalKey: 'page-1-table-1',
      displayName: 'Page 1 table 1',
      kind: 'table',
      ordinal: 0,
      metadata: { confidenceLevel },
    },
    fieldKeys: ['column_001'],
    columns: [],
    rows: [],
    truncated: false,
  };
}

describe('tabular import confidence gate', () => {
  it('allows high-confidence data without an acknowledgement', () => {
    expect(() => assertTabularImportConfidence(preview('high'), false)).not.toThrow();
  });

  it('requires an explicit acknowledgement for medium-confidence data', () => {
    expect(() => assertTabularImportConfidence(preview('medium'), false)).toThrow(
      'Review and confirm this medium-confidence PDF table before importing.',
    );
    expect(() => assertTabularImportConfidence(preview('medium'), true)).not.toThrow();
  });

  it('blocks low-confidence data even if acknowledged', () => {
    expect(() => assertTabularImportConfidence(preview('low'), true)).toThrow(
      'Low-confidence PDF tables cannot be imported.',
    );
  });
});
