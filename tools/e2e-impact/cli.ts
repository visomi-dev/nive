import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { coverageErrors, type Inventory, select, type Selection, type Spec, type Suite } from './impact';
import { suites } from './map';

const cwd = resolve(import.meta.dirname, '../..');
const base = process.env['NX_BASE'] ?? 'origin/main';
const head = process.env['NX_HEAD'] ?? 'HEAD';
const maxBuffer = 10 * 1024 * 1024;

type ReportSuite = {
  suites?: ReportSuite[];
  specs?: {
    file: string;
    line: number;
    tags: string[];
    tests: { projectName: string }[];
  }[];
};

type PlaywrightReport = {
  config: { rootDir: string; projects: { name: string }[] };
  suites: ReportSuite[];
};

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function changedFiles(): string[] {
  const baseCommit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
  const headCommit = git('rev-parse', '--verify', '--end-of-options', `${head}^{commit}`).trim();
  let ancestor = baseCommit;

  // Match Nx's merge-base, fork-point and direct diff fallback order.
  try {
    ancestor = git('merge-base', baseCommit, headCommit).trim();
  } catch {
    try {
      ancestor = git('merge-base', '--fork-point', base, headCommit).trim();
    } catch {
      // Repositories without a shared ancestor can still compare the two trees.
    }
  }

  return git('diff', '--name-only', '--no-renames', '--relative', '-z', ancestor, headCommit, '.')
    .split('\0')
    .filter(Boolean);
}

function discoveredSpecs(tree: ReportSuite[], root: string): Spec[] {
  return tree.flatMap((suite) => [
    ...(suite.specs ?? []).map(({ file, line, tags, tests }) => ({
      file: relative(cwd, resolve(root, file)).split(sep).join('/'),
      line,
      tags: tags.map((tag) => `@${tag}`),
      browsers: tests.map(({ projectName }) => projectName),
    })),
    ...discoveredSpecs(suite.suites ?? [], root),
  ]);
}

function inventory(suite: Suite): Inventory {
  const report: PlaywrightReport = JSON.parse(
    execFileSync('pnpm', ['exec', 'playwright', 'test', '--config', suite.root, '--list', '--reporter=json'], {
      cwd,
      env: {
        ...process.env,
        E2E_AUTH: String(suite.auth),
        E2E_TELEMETRY_DIR: join(cwd, 'tmp/e2e-impact-list'),
      },
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer,
    }),
  );

  return {
    suite,
    specs: discoveredSpecs(report.suites, report.config.rootDir),
    browsers: report.config.projects.map(({ name }) => name).sort(),
  };
}

function nxProjects(full: boolean): string[] {
  const affected = full ? [] : ['--affected', `--base=${base}`, `--head=${head}`];
  const projects: string[] = JSON.parse(
    execFileSync('pnpm', ['nx', 'show', 'projects', '-t', 'e2e', '--json', ...affected], {
      cwd,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer,
    }),
  );

  for (const project of projects) {
    if (suites.every((suite) => !(suite.project === project))) {
      throw new Error(`Missing E2E suite for ${project}`);
    }
  }

  return projects;
}

function gatedSelection(full: boolean, project?: string): Selection[] {
  const projects = nxProjects(full);
  const eligible = suites.filter(
    (suite) => projects.includes(suite.project) && (!project || suite.project === project),
  );

  if (!eligible.length) {
    return [];
  }

  return select(full ? [] : changedFiles(), eligible.map(inventory), full).filter(({ specs }) => specs !== 'none');
}

function run({ project, browser, specs }: Selection): void {
  if (specs === 'none') {
    return;
  }

  const nxArgs = ['nx', 'run', `${project}:e2e`];
  const playwrightArgs: string[] = [];

  if (browser) {
    nxArgs.push('--configuration=auth');
    playwrightArgs.push('--fail-on-flaky-tests', `--project=${browser}`);
  }

  if (specs !== 'all') {
    // The site's telemetry project normally runs as a dependency to get a fresh intake budget.
    // Keep that ordering whenever telemetry is selected and suppress the dependency otherwise.
    if (project === 'web-site' && !specs.includes('apps/web/site/e2e/telemetry.spec.ts')) {
      playwrightArgs.push('--no-deps');
    }

    // Nx run-commands passes --args to a shell. Escape both the regex and its shell argument.
    playwrightArgs.push(...specs.map((file) => `'/${RegExp.escape(file)}$'`));
  }

  if (playwrightArgs.length) {
    nxArgs.push(`--args=${playwrightArgs.join(' ')}`);
  }

  execFileSync('pnpm', nxArgs, { cwd, stdio: 'inherit', timeout: 30 * 60 * 1000 });
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case 'guard': {
    const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
      .split('\0')
      .filter((file) => file && existsSync(join(cwd, file)));
    const errors = coverageErrors(files, suites.map(inventory));

    if (errors.length) {
      console.error(errors.join('\n'));
      process.exitCode = 1;
    } else {
      console.log('E2E tags and source mappings cover the current workspace.');
    }

    break;
  }
  case 'select':
    console.log(JSON.stringify(select(args.length ? args : changedFiles(), suites.map(inventory)), null, 2));
    break;
  case 'ci': {
    const jobs = gatedSelection(args[0] === 'full');

    console.log(
      JSON.stringify({ e2e: jobs.filter(({ browser }) => !browser), auth: jobs.filter(({ browser }) => browser) }),
    );
    break;
  }
  case 'execute':
    run(JSON.parse(args[0] ?? ''));
    break;
  case 'run': {
    const [project] = args;

    if (suites.every((suite) => !(suite.project === project))) {
      throw new Error(`Unknown E2E project: ${project ?? ''}`);
    }

    const jobs = gatedSelection(false, project);

    if (!jobs.length) {
      console.log(`No affected E2E specs for ${project}.`);
    }

    for (const job of jobs) {
      run(job);
    }
    break;
  }
  default:
    throw new Error('Expected guard, select [files...], ci [full], execute <selection>, or run <project>.');
}
