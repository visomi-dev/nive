import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import type { readPdf } from '../index';

import { pdfLimits } from './pdf-limits';
import { reconcileStatement } from './reconcile-statement';
import { runPdfChild } from './run-pdf-child';

const worker = new URL('../../../../../dist/apps/jobs/worker/', import.meta.url);
const fixtures = new URL('../../tests/fixtures/', import.meta.url);
const childFixture = new URL('child-limits.mjs', fixtures);
const launcher = new URL('pdf-isolate', worker);
const readerPath = fileURLToPath(new URL('pdf-reader.js', worker));

async function read(bytes: Uint8Array) {
  const bundled: { readPdf: typeof readPdf } = await import(/* @vite-ignore */ readerPath);

  return bundled.readPdf(bytes, { signal: new AbortController().signal });
}

function fixture(name: string) {
  return readFile(new URL(name, fixtures));
}

it('recovers dates and exact amounts from the bundled parser by row and column', async () => {
  const bytes = await fixture('text.pdf');
  const result = await read(bytes);

  if (result.status !== 'text') {
    throw new Error('fixture_text_expected');
  }

  const [page] = result.pages;

  if (page.status !== 'text') {
    throw new Error('fixture_text_page_expected');
  }

  const rows = [120, 140].map((y) =>
    page.runs
      .filter((run) => run.y === y && run.text.trim())
      .sort((a, b) => a.x - b.x)
      .map((run) => run.text),
  );

  expect(rows).toEqual([
    ['2026-01-18', 'Mercado', '-102.72'],
    ['2026-01-19', 'Deposito', '90071992547409.93'],
  ]);
  expect(
    reconcileStatement({
      currency: 'MXN',
      movements: rows.map((row) => row[2]),
      opening: page.runs.find((run) => run.x === 210 && run.y === 88)?.text,
      closing: page.runs.find((run) => run.x === 210 && run.y === 180)?.text,
    }).balance,
  ).toBe('matches');
  expect(page.runs.some((run) => run.lineBreakAfter)).toBe(true);
  expect(result.scannedParts).toEqual([]);
}, 15_000);

it.each([
  ['password.pdf', 'password'],
  ['damaged.pdf', 'damaged'],
  ['too-long.pdf', 'too_long'],
] as const)('returns a controlled status for %s', async (file, status) => {
  const bytes = await fixture(file);

  await expect(read(bytes)).resolves.toEqual({ status });
});

it('labels and preserves the image on a single scanned page', async () => {
  const source = await fixture('scanned.pdf');
  const result = await read(source);

  if (result.status !== 'scanned') {
    throw new Error('fixture_scan_expected');
  }

  expect(result.pages).toEqual([{ pageNumber: 1, status: 'scanned' }]);
  const [part] = result.scannedParts;

  expect(part.pageNumbers).toEqual([1]);
  const bytes = Buffer.from(part.pdfBase64, 'base64');

  expect(bytes.subarray(0, 4).toString()).toBe('%PDF');
  expect(bytes.includes('/Subtype /Image')).toBe(true);
}, 15_000);

it('selects scanned pages independently and emits parts of at most 15 pages', async () => {
  const source = await fixture('mixed.pdf');
  const result = await read(source);

  if (result.status !== 'text') {
    throw new Error('fixture_mixed_expected');
  }

  expect(result.pages.filter((page) => page.status === 'text').map((page) => page.pageNumber)).toEqual([1, 18]);
  expect(result.pages.filter((page) => page.status === 'scanned')).toHaveLength(16);
  expect(result.scannedParts.map(({ pageNumbers }) => pageNumbers)).toEqual([
    Array.from({ length: 15 }, (_, index) => index + 2),
    [17],
  ]);
  for (const part of result.scannedParts) {
    const parsed = await read(Buffer.from(part.pdfBase64, 'base64'));

    if (parsed.status !== 'scanned') {
      throw new Error(`Expected scanned PDF part starting at page ${part.pageNumbers[0]}, got ${parsed.status}`);
    }

    expect(parsed.pages).toHaveLength(part.pageNumbers.length);
  }
}, 30_000);

it.each([
  ['memory', 'damaged'],
  ['output', 'too_large'],
  ['isolation', 'password'],
  ['invalid-json', 'damaged'],
  ['invalid-shape', 'damaged'],
] as const)(
  'contains child mode %s',
  async (mode, status) => {
    await expect(runPdfChild(launcher, childFixture, Buffer.from(mode), new AbortController().signal)).resolves.toEqual(
      {
        status,
      },
    );
  },
  15_000,
);

it('kills a hanging child at the deadline or on abort', async () => {
  const bytes = Buffer.from('time');
  const signal = new AbortController().signal;

  await expect(runPdfChild(launcher, childFixture, bytes, signal, 500)).resolves.toEqual({ status: 'timeout' });

  await expect(runPdfChild(launcher, childFixture, bytes, AbortSignal.timeout(500))).resolves.toEqual({
    status: 'timeout',
  });

  await expect(runPdfChild(launcher, childFixture, bytes, AbortSignal.abort())).resolves.toEqual({ status: 'timeout' });
});

it('bounds input and controls failure to launch', async () => {
  const signal = new AbortController().signal;

  await expect(runPdfChild(launcher, childFixture, new Uint8Array(pdfLimits.inputBytes + 1), signal)).resolves.toEqual({
    status: 'too_large',
  });

  await expect(runPdfChild(new URL('missing', worker), childFixture, new Uint8Array(), signal)).resolves.toEqual({
    status: 'damaged',
  });
});
