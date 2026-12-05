import { matchesGlob } from 'node:path';

import { crossFeatureSpecs, runAll, sourceRoots, sourceTags, suites } from './map';

export type Suite = (typeof suites)[number];

export type Spec = {
  file: string;
  line: number;
  tags: string[];
  browsers: string[];
};

export type Inventory = { suite: Suite; specs: Spec[]; browsers: string[] };

export type Selection = {
  project: Suite['project'];
  browser: string;
  specs: 'all' | 'none' | string[];
};

const areaTags = new Set<string>(Object.values(sourceTags).flat());
const areaEntries = Object.entries(sourceTags);
const maxTagsPerFile = 3;

function matches(file: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(file, glob));
}

function mappedTags(file: string): string[] {
  return areaEntries.flatMap(([glob, tags]) => (matchesGlob(file, glob) ? tags : []));
}

function isPlaywrightSpec(file: string): boolean {
  return (
    /\.(spec|test)\.[cm]?[jt]sx?$/.test(file) &&
    suites.some(({ root, testDir }) => file.startsWith(`${root}/${testDir}/`))
  );
}

export function select(changedFiles: readonly string[], inventories: readonly Inventory[], full = false): Selection[] {
  const changedSpecs = new Set(changedFiles.filter(isPlaywrightSpec));
  const tags = new Set<string>();

  for (const file of changedFiles) {
    if (matches(file, runAll)) {
      full = true;
      break;
    }

    if (changedSpecs.has(file)) {
      continue;
    }

    const mapped = mappedTags(file);

    if (mapped.length === 0) {
      full = true;
      break;
    }

    for (const tag of mapped) {
      tags.add(tag);
    }
  }

  const jobs: Selection[] = [];

  for (const { suite, specs, browsers } of inventories) {
    const affected = specs.filter((spec) => changedSpecs.has(spec.file) || spec.tags.some((tag) => tags.has(tag)));

    // The auth suite has a CI job per browser. Other suites run together in one job per Nx project.
    for (const browser of suite.auth ? browsers : ['']) {
      const files = affected.filter((spec) => !browser || spec.browsers.includes(browser)).map((spec) => spec.file);
      const selected = files.length ? [...new Set(files)].sort() : 'none';

      jobs.push({ project: suite.project, browser, specs: full ? 'all' : selected });
    }
  }

  return jobs;
}

function exceedsTagLimit(file: string, tags: ReadonlySet<string>): boolean {
  const allowed = crossFeatureSpecs[file] ?? [];

  return tags.size > maxTagsPerFile && [...tags].some((tag) => !allowed.includes(tag));
}

export function coverageErrors(files: readonly string[], inventories: readonly Inventory[]): string[] {
  const errors = new Set<string>();
  const tagsByFile = new Map<string, Set<string>>();

  for (const { file, line, tags } of inventories.flatMap(({ specs }) => specs)) {
    const fileTags = tagsByFile.get(file) ?? new Set<string>();

    tagsByFile.set(file, fileTags);

    if (tags.every((tag) => !areaTags.has(tag))) {
      errors.add(`${file}:${line} needs an area tag`);
    }

    for (const tag of tags) {
      if (areaTags.has(tag)) {
        fileTags.add(tag);
      } else {
        errors.add(`${file}:${line} has unknown area tag ${tag}`);
      }
    }
  }

  for (const [file, tags] of tagsByFile) {
    if (exceedsTagLimit(file, tags)) {
      errors.add(
        `${file} has more than ${maxTagsPerFile} area tags outside its allowlist (${[...tags].sort().join(', ')})`,
      );
    }
  }

  for (const file of files) {
    if (isPlaywrightSpec(file) && !tagsByFile.has(file)) {
      errors.add(`${file} is missing from Playwright discovery`);
    }

    if (sourceRoots.some((root) => file.startsWith(root)) && !matches(file, runAll) && !mappedTags(file).length) {
      errors.add(`${file} needs an area mapping or runAll rule`);
    }
  }

  return [...errors].sort();
}
