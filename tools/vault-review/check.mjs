import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { matchesGlob } from 'node:path';

const require = createRequire(import.meta.url);
// Nx already ships this parser for pnpm lockfiles.
const { parseAllDocuments } = createRequire(require.resolve('nx/package.json'))('yaml');
const policyPath = 'docs/vault-security-review.md';
const projects = [
  'libs/web/frontend/angular',
  'libs/web/frontend/db',
  'libs/shared/db',
  'libs/shared/finance',
  'libs/shared/household',
  'libs/backend/db',
  'apps/web/api',
  'apps/web/app/account',
  'apps/web/gateway',
  'apps/web/realtime',
  'apps/web/app/vault',
  'apps/cli/runtime',
];

export function readPolicy(document) {
  return (document.match(/^```vault-review-paths\n([\s\S]+?)^```$/m)?.[1] ?? '').trim().split('\n').filter(Boolean);
}

export function readLockfile(contents) {
  const documents = parseAllDocuments(contents);

  if (documents.some((document) => document.errors.length)) {
    throw new Error('Invalid pnpm lockfile');
  }

  const lock = documents
    .map((document) => document.toJS())
    .filter((document) => document?.importers)
    .at(-1);

  if (!lock?.snapshots || !lock?.packages) {
    throw new Error('Missing pnpm package resolutions');
  }

  return lock;
}

export function productionClosure({ importers, packages, snapshots, patchedDependencies }, roots = projects) {
  const closure = new Map();
  const visitedImporters = new Set();

  function visitImporter(path) {
    if (visitedImporters.has(path)) {
      return;
    }

    visitedImporters.add(path);

    const importer = importers[path];

    if (!importer) {
      throw new Error('Missing pnpm importer');
    }

    for (const [name, { version }] of Object.entries({ ...importer.dependencies, ...importer.optionalDependencies })) {
      closure.set(`importer ${path}: ${name}`, version);
      visit(name, version, path);
    }
  }

  function visit(name, version, path) {
    if (version.startsWith('link:')) {
      const url = new URL(version.slice(5), `file:///${path}/`);

      visitImporter(url.pathname.slice(1));

      return;
    }

    // Aliases are already encoded as name@version in a pnpm snapshot reference.
    const id = /^(?:@[^/]+\/)?[^@()]+@/.test(version) ? version : `${name}@${version}`;
    const packageId = id.split('(')[0];

    if (closure.has(id)) {
      return;
    }

    const snapshot = snapshots[id];

    if (!snapshot || !packages[packageId]) {
      throw new Error('Missing pnpm production dependency');
    }

    closure.set(id, { snapshot, package: packages[packageId], patch: patchedDependencies?.[packageId] });

    for (const [dependency, ref] of Object.entries({ ...snapshot.dependencies, ...snapshot.optionalDependencies })) {
      visit(dependency, ref, path);
    }
  }

  for (const root of roots) {
    visitImporter(importers[root] ? root : '.');
  }

  return closure;
}

export function reviewChanges(before, after, changedFiles) {
  const paths = new Set([...readPolicy(before.policy), ...readPolicy(after.policy)]);

  if (!paths.size) {
    throw new Error('Missing vault review paths');
  }

  const files = changedFiles.filter((file) => [...paths].some((glob) => matchesGlob(file, glob)));
  const dependencies = [];

  if (before.lockfile !== after.lockfile) {
    const oldClosure = productionClosure(readLockfile(before.lockfile));
    const newClosure = productionClosure(readLockfile(after.lockfile));

    for (const key of new Set([...oldClosure.keys(), ...newClosure.keys()])) {
      if (!isDeepStrictEqual(oldClosure.get(key), newClosure.get(key))) {
        dependencies.push(key);
      }
    }
  }

  return { files: files.sort(), dependencies: dependencies.sort() };
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

function revision(ref) {
  const policyExists = git('ls-tree', '--name-only', ref, '--', policyPath).trim();

  return {
    policy: policyExists ? git('show', `${ref}:${policyPath}`) : '',
    lockfile: git('show', `${ref}:pnpm-lock.yaml`),
  };
}

function report({ files, dependencies }) {
  if (!files.length && !dependencies.length) {
    return;
  }

  console.log(
    '::warning title=Vault security review::Review changes that can affect vault encryption or security headers.',
  );
  const rows = [...files, ...dependencies].map((entry) => `- ${JSON.stringify(entry).replaceAll('<', '&lt;')}`);
  const summary = `## Vault security review\n\nSee ${policyPath}.\n\n${rows.join('\n')}\n`;

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } else {
    console.log(summary);
  }
}

if (import.meta.main) {
  try {
    const [base, head] = process.argv.slice(2);
    const ancestor = git('merge-base', base, head).trim();
    const paths = git('diff', '--name-only', '--no-renames', '-z', ancestor, head, '--').split('\0').filter(Boolean);

    report(reviewChanges(revision(ancestor), revision(head), paths));
  } catch {
    const warning =
      'Vault security review could not compare the revisions. Review the lockfile and protected paths manually.';

    console.log(`::warning title=Vault security review::${warning}`);

    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Vault security review\n\n${warning}\n`);
    }
  }
}
