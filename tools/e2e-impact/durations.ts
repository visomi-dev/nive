import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { isPlaywrightSpec } from './import-graph';

const milliseconds = z.int().nonnegative();
const summary = z.array(
  z.strictObject({
    file: z.string().min(1),
    project: z.string().min(1),
    durationMs: milliseconds,
    tests: z.int().positive(),
  }),
);
const durationTable = z.record(z.string(), z.record(z.string(), milliseconds));

export const summaryFilename = 'e2e-spec-durations.json';
export type DurationSummary = z.infer<typeof summary>;
export type Durations = z.infer<typeof durationTable>;

export function median(values: readonly number[]): number | undefined {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  if (!sorted.length) {
    return undefined;
  }

  return sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2;
}

export function readDurations(file: string): Durations {
  return durationTable.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function readSummaries(directory: string): DurationSummary[] {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(
    (file) => file.isFile() && file.name === summaryFilename,
  );

  if (!files.length) {
    throw new Error(`No ${summaryFilename} files found in ${directory}`);
  }

  return files.map(({ parentPath, name }) => summary.parse(JSON.parse(readFileSync(join(parentPath, name), 'utf8'))));
}

export function mergeDurations(summaries: readonly DurationSummary[]): Durations {
  const projects = new Map<string, Map<string, number[]>>();

  for (const { file, project, durationMs } of summaries.flat()) {
    const files = projects.get(project) ?? new Map<string, number[]>();
    const samples = files.get(file) ?? [];

    projects.set(project, files);
    files.set(file, samples);
    samples.push(durationMs);
  }

  return Object.fromEntries(
    [...projects.keys()].sort().map((project) => {
      const files = projects.get(project)!;

      return [
        project,
        Object.fromEntries([...files.keys()].sort().map((file) => [file, Math.round(median(files.get(file)!)!)])),
      ];
    }),
  );
}

export function durationErrors(files: readonly string[], durations: Durations): string[] {
  const currentSpecs = new Set(files.filter(isPlaywrightSpec));

  return Object.entries(durations).flatMap(([project, timings]) =>
    Object.keys(timings)
      .filter((file) => !currentSpecs.has(file))
      .map((file) => `durations.json: ${JSON.stringify(project)} references missing spec ${JSON.stringify(file)}`),
  );
}
