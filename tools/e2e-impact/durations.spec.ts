import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { durationErrors, median, mergeDurations, readDurations, readSummaries, summaryFilename } from './durations';

const file = 'apps/web/app-e2e/auth/access.auth.spec.ts';
const project = 'auth-chromium';

test('takes the median of measurements for each file and project', () => {
  expect(median([])).toBeUndefined();
  expect(median([16, 20])).toBe(18);
  expect(
    mergeDurations([
      [
        { file, project, tests: 2, durationMs: 140 },
        { file, project: 'auth-webkit', tests: 1, durationMs: 30 },
      ],
      [{ file, project, tests: 2, durationMs: 10 }],
      [{ file, project, tests: 2, durationMs: 20 }],
    ]),
  ).toEqual({ [project]: { [file]: 20 }, 'auth-webkit': { [file]: 30 } });
});

test('reads nested summaries and rejects fields outside the timing schema', () => {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-durations-'));

  try {
    expect(() => readSummaries(directory)).toThrow(`No ${summaryFilename} files found`);

    const artifact = join(directory, 'e2e-durations-auth-e2e-0-1');
    const output = join(artifact, summaryFilename);
    const rows = [{ file, project, tests: 2, durationMs: 100 }];

    mkdirSync(artifact);
    writeFileSync(output, JSON.stringify(rows));
    writeFileSync(join(artifact, 'other.json'), 'unrelated');

    expect(readSummaries(directory)).toEqual([rows]);
    writeFileSync(output, JSON.stringify([{ ...rows[0], title: 'extra field' }]));
    expect(() => readSummaries(directory)).toThrow();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects stale spec paths and invalid timings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-duration-table-'));

  try {
    const table = join(directory, 'durations.json');

    writeFileSync(table, JSON.stringify({ [project]: { [file]: 100 } }));
    expect(durationErrors([file], readDurations(table))).toEqual([]);
    expect(durationErrors([], readDurations(table))).toEqual([
      `durations.json: "${project}" references missing spec "${file}"`,
    ]);
    writeFileSync(table, JSON.stringify({ [project]: { [file]: -1 } }));
    expect(() => readDurations(table)).toThrow();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
