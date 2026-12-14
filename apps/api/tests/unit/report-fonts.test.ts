import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';

// The brand fonts are read from disk once, when the report module loads, and never per render (pdf.ts refuses every
// request, so they travel inside the page as data URLs).
describe('report fonts', () => {
  afterEach(() => { vi.doUnmock('node:fs'); vi.resetModules(); });

  it('reads the five font files once, at load, and none per render', async () => {
    vi.resetModules();
    const reads: string[] = [];
    vi.doMock('node:fs', async original => {
      const fs = await original<typeof import('node:fs')>();
      return { ...fs, readFileSync: ((path: string, ...rest: unknown[]) => {
        reads.push(String(path));
        return (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
      }) as typeof fs.readFileSync };
    });
    const { renderQuickScanHtml } = await import('../../src/report/quick-scan.js');
    const fonts = reads.filter(path => path.endsWith('.woff2'));
    expect(fonts).toHaveLength(5);
    expect(fonts.every(path => path.includes('@fontsource'))).toBe(true);
    renderQuickScanHtml(fixtureResult(), 'COMPLETED');
    renderQuickScanHtml(fixtureResult(), 'PARTIAL');
    expect(reads.filter(path => path.endsWith('.woff2'))).toHaveLength(5);
  });
});
