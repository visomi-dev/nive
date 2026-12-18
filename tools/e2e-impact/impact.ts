import { matchesGlob } from 'node:path';

import { type ImportGraph, isPlaywrightSpec, isTestOnlyCandidate, isTestSpec, type Snapshot } from './import-graph';
import {
  crossFeatureSpecs,
  globalEntrypoints,
  noE2e,
  personalImportFixtures,
  projectConfig,
  runAll,
  sourceRoots,
  sourceTags,
  type suites,
  viaImportGraph,
} from './map';
import { changedTranslations, translationCatalog } from './xliff';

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
const maxAuthStressSpecs = 4;

function matches(file: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(file, glob));
}

function noE2eRule(file: string): string | undefined {
  // Astro can publish Markdown, and the personal import journeys load fixtures from docs.
  if ((file.startsWith('apps/web/site/src/') && file.endsWith('.md')) || matchesGlob(file, personalImportFixtures)) {
    return undefined;
  }

  return noE2e.find((glob) => matchesGlob(file, glob));
}

function mappedTags(file: string): string[] {
  return areaEntries.flatMap(([glob, tags]) => (matchesGlob(file, glob) ? tags : []));
}

type Evidence = {
  before: Snapshot;
  after: Snapshot;
  graphs: () => readonly ImportGraph[];
};

type Plan = {
  reasons: string[];
  tags: Set<string>;
  specs: Set<string>;
  projects: Set<Suite['project']>;
  full: boolean;
};

function graphPaths(file: string, graph: ImportGraph): Map<string, string> {
  if (graph.unreadable) {
    throw new Error(graph.unreadable);
  }

  const paths = new Map([[file, file]]);

  for (const [dependency, path] of paths) {
    const globalRule = globalEntrypoints.find(
      (glob) => matchesGlob(dependency, glob) && !isTestOnlyCandidate(dependency),
    );
    const uncertainty = graph.uncertainties.get(dependency);

    if (globalRule || uncertainty) {
      throw new Error(`${globalRule ?? uncertainty} via ${path}`);
    }

    const importers = graph.importers.get(dependency) ?? [];
    // Start public binding traversal at the edited barrel so sibling exports keep their own paths.
    const barrelImporters = dependency === file ? (graph.barrelImporters.get(file) ?? []) : [];

    for (const { importer, route } of [...importers, ...barrelImporters]) {
      // A literal route mount loads a mapped feature. Other uses of the dependency
      // can still reach the router or the application entry point through eager edges.
      if (route && importer === 'apps/web/app/src/app/app.routes.ts' && mappedTags(dependency).length) {
        continue;
      }

      if (!paths.has(importer)) {
        paths.set(importer, `${path} -> ${importer}`);
      }
    }
  }

  return paths;
}

function hasGraphImporters(file: string, graph: ImportGraph): boolean {
  return graph.importers.has(file) || graph.barrelImporters.has(file);
}

export function planSelection(changedFiles: readonly string[], full = false, evidence?: Evidence): Plan {
  const plan: Plan = { reasons: [], tags: new Set(), specs: new Set(), projects: new Set(), full };

  if (full) {
    plan.reasons.push('runAll: full mode requested');

    return plan;
  }

  function addSpec(file: string, reason: string) {
    plan.specs.add(file);
    plan.reasons.push(`spec ${file} via ${reason}`);
  }

  function addTags(tags: string[], reason: string) {
    for (const tag of new Set(tags)) {
      plan.tags.add(tag);
      plan.reasons.push(`tag ${tag} via ${reason}`);
    }
  }

  function addGraphPaths(file: string, reason: string, testCandidate: boolean): void {
    const graphs = evidence?.graphs().filter((graph) => graph.files.has(file)) ?? [];

    if (!graphs.length) {
      throw new Error(`import graph has no evidence for ${reason}`);
    }

    const origin = reason.startsWith('translation unit') ? ` (${reason})` : '';
    let testOnly = testCandidate;

    for (const graph of graphs) {
      if (testCandidate && !graph.unreadable && !hasGraphImporters(file, graph)) {
        continue;
      }

      testOnly = false;
      let mapped = false;

      for (const [reached, path] of graphPaths(file, graph)) {
        if (isPlaywrightSpec(reached)) {
          addSpec(reached, `import graph ${path}${origin}`);
          mapped = true;
          continue;
        }

        const tags = sourceRoots.some((root) => reached.startsWith(root)) ? mappedTags(reached) : [];

        if (tags.length) {
          addTags(tags, `import graph ${path}${origin}`);
          mapped = true;
        }
      }

      if (!mapped) {
        throw new Error(`import graph reaches no tagged source or spec from ${reason}`);
      }
    }

    if (testOnly) {
      plan.reasons.push(`no E2E: Vitest-only ${reason} has no production or Playwright importers`);
    }
  }

  function addPath(file: string, reason: string): void {
    if (file === projectConfig) {
      plan.projects.add('web-app-e2e');
      plan.reasons.push(`suite web-app-e2e via project config ${reason}`);

      return;
    }

    const inactiveRule = noE2eRule(file);

    if (inactiveRule) {
      plan.reasons.push(`no E2E: rule ${inactiveRule} matched ${reason}`);

      return;
    }

    const testCandidate = isTestOnlyCandidate(file);
    const rule = runAll.find((glob) => matchesGlob(file, glob));

    // A colocated unit spec can match a global source glob such as app.*.
    if (rule && !(testCandidate && isTestSpec(file))) {
      throw new Error(`rule ${rule} matched ${reason}`);
    }

    if (isPlaywrightSpec(file)) {
      addSpec(file, reason);
    } else if (testCandidate || matches(file, viaImportGraph)) {
      addGraphPaths(file, reason, testCandidate);
    } else {
      const tags = mappedTags(file);

      if (!tags.length) {
        throw new Error(`no area mapping for ${reason}`);
      }

      addTags(tags, reason);
    }
  }

  function addTranslations(file: string): void {
    if (!evidence) {
      throw new Error('no XLIFF snapshots');
    }

    const { before, after } = evidence;
    const sourceCatalog = file.replace(/messages[^/]*\.xlf$/, 'messages.xlf');
    const localized = file !== sourceCatalog;
    const units = changedTranslations(
      before.read(file),
      after.read(file),
      localized ? () => before.read(sourceCatalog) : undefined,
      localized ? () => after.read(sourceCatalog) : undefined,
    );

    if (!units.length) {
      plan.reasons.push(`no source or target changes in ${file}`);
    }

    for (const { id, files } of units) {
      if (!files.length) {
        throw new Error(`translation unit ${id} has no sourcefile context`);
      }

      for (const source of files) {
        addPath(source.replace(/^\.\//, ''), `translation unit ${id} in ${file} -> ${source}`);
      }
    }
  }

  for (const file of [...new Set(changedFiles)].sort()) {
    try {
      if (!matchesGlob(file, translationCatalog)) {
        addPath(file, `path ${file}`);
        continue;
      }

      addTranslations(file);
    } catch (error) {
      plan.full = true;
      const detail = error instanceof Error ? error.message : 'selection evidence unavailable';

      plan.reasons.push(`runAll: ${file}: ${detail}`);
      // Continue recording independent reasons for changes even after a full run is required.
    }
  }

  plan.reasons = [...new Set(plan.reasons)];

  return plan;
}

export function selectionJobs(plan: Plan, inventories: readonly Inventory[]): Selection[] {
  const jobs: Selection[] = [];

  for (const { suite, specs, browsers } of inventories) {
    const affected = specs.filter((spec) => plan.specs.has(spec.file) || spec.tags.some((tag) => plan.tags.has(tag)));

    // The auth suite has a CI job per browser. Other suites run together in one job per Nx project.
    for (const browser of suite.auth ? browsers : ['']) {
      const files = affected.filter((spec) => !browser || spec.browsers.includes(browser)).map((spec) => spec.file);
      const selected = files.length ? [...new Set(files)].sort() : 'none';

      jobs.push({
        project: suite.project,
        browser,
        specs: plan.full || plan.projects.has(suite.project) ? 'all' : selected,
      });
    }
  }

  return jobs;
}

export function select(
  changedFiles: readonly string[],
  inventories: readonly Inventory[],
  full = false,
  evidence?: Evidence,
): Selection[] {
  return selectionJobs(planSelection(changedFiles, full, evidence), inventories);
}

export function authStressJobs(
  mode: string | undefined,
  changedFiles: () => readonly string[],
  authInventory: () => Inventory,
): Selection[] {
  if (mode !== 'pull_request') {
    return [];
  }

  const changed = new Set(changedFiles().filter((file) => file.endsWith('.auth.spec.ts')));

  if (!changed.size) {
    return [];
  }

  const inventory = authInventory();
  const files = [...new Set(inventory.specs.map(({ file }) => file).filter((file) => changed.has(file)))];

  const migration = /\/(?:custody-migration|legacy-redirect)\.auth\.spec\.ts$/;
  const priority = files.filter((file) => migration.test(file)).sort();
  const other = files.filter((file) => !migration.test(file)).sort();
  const selected = [...priority, ...other].slice(0, maxAuthStressSpecs);

  return select(selected, [inventory]).filter(({ specs }) => Array.isArray(specs));
}

function exceedsTagLimit(file: string, tags: ReadonlySet<string>): boolean {
  const allowed = crossFeatureSpecs[file] ?? [];

  return tags.size > maxTagsPerFile && [...tags].some((tag) => !allowed.includes(tag));
}

function hasSourceRule(file: string): boolean {
  return (
    matches(file, runAll) ||
    matches(file, viaImportGraph) ||
    isTestOnlyCandidate(file) ||
    Boolean(noE2eRule(file)) ||
    mappedTags(file).length > 0
  );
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

    if (sourceRoots.some((root) => file.startsWith(root)) && !hasSourceRule(file)) {
      errors.add(`${file} needs an area mapping or an explicit selection rule`);
    }
  }

  return [...errors].sort();
}
