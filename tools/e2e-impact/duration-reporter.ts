import { writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

import type { DurationSummary } from './durations';

export default class DurationReporter implements Reporter {
  private readonly files = new Map<string, { row: DurationSummary[number]; tests: Set<string> }>();

  onTestEnd(test: TestCase, result: TestResult): void {
    const project = test.parent.project()?.name;

    if (!project || result.workerIndex < 0 || result.status === 'skipped') {
      return;
    }

    const file = relative(workspaceRoot, test.location.file).split(sep).join('/');
    const key = JSON.stringify([project, file]);
    const entry = this.files.get(key) ?? {
      row: { file, project, durationMs: 0, tests: 0 },
      tests: new Set<string>(),
    };

    entry.row.durationMs += result.duration;
    entry.tests.add(test.id);
    this.files.set(key, entry);
  }

  onEnd(): void {
    const output = process.env['E2E_TIMINGS_FILE'];

    if (!output) {
      return;
    }

    const rows = [...this.files.values()].map(({ row, tests }) => ({ ...row, tests: tests.size }));

    writeFileSync(output, `${JSON.stringify(rows, null, 2)}\n`);
  }

  printsToStdio(): boolean {
    return false;
  }
}
