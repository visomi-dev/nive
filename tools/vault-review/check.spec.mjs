import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { productionClosure, readLockfile, reviewChanges } from './check.mjs';

const policy = readFileSync(new URL('../../docs/vault-security-review.md', import.meta.url), 'utf8');
const fixture = () => ({
  importers: {
    '.': {
      dependencies: { wrapper: { specifier: '^1.0.0', version: '1.0.0(peer@2.0.0)' } },
      devDependencies: { test: { specifier: '1.0.0', version: '1.0.0' } },
    },
  },
  packages: { 'wrapper@1.0.0': {}, 'peer@2.0.0': {}, 'nested@1.0.0': {}, 'test@1.0.0': {} },
  snapshots: {
    'wrapper@1.0.0(peer@2.0.0)': { dependencies: { peer: '2.0.0' }, optionalDependencies: { nested: '1.0.0' } },
    'peer@2.0.0': {},
    'nested@1.0.0': {},
    'test@1.0.0': {},
  },
});

test('reads workspace, peer and optional edges and excludes dev dependencies', () => {
  const lock = fixture();

  lock.importers['apps/crypto'] = { dependencies: { local: { version: 'link:../../libs/local' } } };
  lock.importers['libs/local'] = lock.importers['.'];

  const closure = productionClosure(lock, ['apps/crypto']);

  assert.ok(closure.has('peer@2.0.0'));
  assert.ok(closure.has('nested@1.0.0'));
  assert.ok(closure.has('wrapper@1.0.0(peer@2.0.0)'));
  assert.ok(!closure.has('test@1.0.0'));
});

test('warns on optional resolution and integrity changes, not range-only or dev changes', () => {
  const before = fixture();
  const after = fixture();

  after.importers['.'].dependencies.wrapper.specifier = '1.0.0';
  after.packages['test@1.0.0'].resolution = { integrity: 'synthetic-fixture' };

  const compare = () =>
    reviewChanges({ policy, lockfile: JSON.stringify(before) }, { policy, lockfile: JSON.stringify(after) }, []);

  assert.deepEqual(compare().dependencies, []);
  after.packages['peer@2.0.0'].resolution = { integrity: 'synthetic-fixture' };
  delete after.snapshots['wrapper@1.0.0(peer@2.0.0)'].optionalDependencies;

  assert.deepEqual(compare().dependencies, ['nested@1.0.0', 'peer@2.0.0', 'wrapper@1.0.0(peer@2.0.0)']);
});

test('uses the paths documented at either revision', () => {
  const lockfile = JSON.stringify(fixture());
  const files = ['apps/cli/runtime/src/vault-agent.ts', 'apps/web/app/src/server.ts', 'README.md'];
  const { files: matched } = reviewChanges({ policy, lockfile }, { policy: '', lockfile }, files);

  assert.deepEqual(matched, files.slice(0, 2));
});

test('reads pnpm 12 workspace resolutions after the package manager document', () => {
  const lock = readLockfile(readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8'));

  assert.ok(Object.keys(lock.importers['.'].dependencies).length > 0);
  assert.ok(productionClosure(lock).size > Object.keys(lock.importers['.'].dependencies).length);
});

test('identical revisions do not report a warning after the policy is tracked', () => {
  const actual = execFileSync('node', [new URL('./check.mjs', import.meta.url).pathname, 'HEAD', 'HEAD'], {
    encoding: 'utf8',
  });

  // At introduction, the parent revision has no policy. The CLI should request manual review.
  const tracked = execFileSync('git', ['ls-tree', 'HEAD', '--', 'docs/vault-security-review.md'], { encoding: 'utf8' });

  assert.equal(actual.includes('::warning'), !tracked);
});
