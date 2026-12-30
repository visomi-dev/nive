import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { TestCase, TestResult } from '@playwright/test/reporter';
import { afterEach, expect, test, vi } from 'vitest';

import DurationReporter from './duration-reporter';
import { summaryFilename } from './durations';

const file = 'apps/web/app-e2e/auth/access.auth.spec.ts';

function testCase(id: string, project: string): TestCase {
  return {
    id,
    title: 'Private test title',
    location: { file: join(workspaceRoot, file), line: 42, column: 1 },
    parent: { project: () => ({ name: project }) },
  } as TestCase;
}

function result(duration: number, status: TestResult['status'] = 'passed', workerIndex = 0): TestResult {
  return { duration, status, workerIndex, errors: [{ message: 'Private error' }] } as TestResult;
}

afterEach(() => vi.unstubAllEnvs());

test('writes only file, project, duration and distinct executed test count', () => {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-duration-reporter-'));

  try {
    const output = join(directory, summaryFilename);
    const reporter = new DurationReporter();
    const chromium = testCase('chromium-1', 'auth-chromium');

    vi.stubEnv('E2E_TIMINGS_FILE', output);
    reporter.onTestEnd(chromium, result(30, 'failed'));
    reporter.onTestEnd(chromium, result(20));
    reporter.onTestEnd(testCase('chromium-2', 'auth-chromium'), result(10));
    reporter.onTestEnd(testCase('chromium-3', 'auth-chromium'), result(0, 'skipped'));
    reporter.onTestEnd(testCase('chromium-4', 'auth-chromium'), result(0, 'interrupted', -1));
    reporter.onTestEnd(testCase('firefox-1', 'auth-firefox'), result(5));
    reporter.onEnd();

    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual([
      { file, project: 'auth-chromium', durationMs: 60, tests: 2 },
      { file, project: 'auth-firefox', durationMs: 5, tests: 1 },
    ]);
    expect(reporter.printsToStdio()).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('writes nothing when no timing path is configured', () => {
  vi.stubEnv('E2E_TIMINGS_FILE', '');
  const reporter = new DurationReporter();

  reporter.onTestEnd(testCase('chromium-1', 'auth-chromium'), result(10));

  expect(() => reporter.onEnd()).not.toThrow();
});
