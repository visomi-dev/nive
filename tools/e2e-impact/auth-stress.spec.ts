import { describe, expect, test } from 'vitest';

import { authStressJobs, type Inventory } from './impact';
import { suites } from './map';

const authSuite = suites[2];
const browsers = ['auth-chromium', 'auth-firefox', 'auth-webkit'];

function authSpec(name: string): string {
  return `${authSuite.root}/${authSuite.testDir}/${name}.auth.spec.ts`;
}

const access = authSpec('access');
const cloud = authSpec('cloud');
const passkeys = authSpec('passkeys');
const password = authSpec('password');
const vault = authSpec('vault');

function authInventory(): Inventory {
  return {
    suite: authSuite,
    browsers,
    specs: [
      ...[access, cloud, password, vault].map((file) => ({ file, line: 1, tags: [], browsers })),
      { file: passkeys, line: 1, tags: [], browsers: ['auth-chromium'] },
      { file: passkeys, line: 2, tags: [], browsers: ['auth-chromium'] },
    ],
  };
}

describe('PR auth stress selection', () => {
  test('creates one job per directly changed spec and browser that discovers it', () => {
    const changed = [passkeys, access, authSpec('deleted'), 'apps/web/app/src/app/db/example-pairing-code.ts'];

    expect(authStressJobs('pull_request', () => changed, authInventory)).toEqual([
      { project: 'web-app-e2e', browser: 'auth-chromium', specs: [access] },
      { project: 'web-app-e2e', browser: 'auth-chromium', specs: [passkeys] },
      { project: 'web-app-e2e', browser: 'auth-firefox', specs: [access] },
      { project: 'web-app-e2e', browser: 'auth-webkit', specs: [access] },
    ]);
  });

  test('adds no jobs for a PR without directly changed auth specs', () => {
    const changed = ['apps/web/app-e2e/src/auth-links.spec.ts', 'apps/web/app-e2e/auth/support/fixtures.ts'];

    expect(authStressJobs('pull_request', () => changed, authInventory)).toEqual([]);
  });

  test('adds no jobs in full mode on pushes to main', () => {
    expect(authStressJobs('full', () => [access], authInventory)).toEqual([]);
  });

  test('caps the deduplicated changed files at the first four paths across browsers', () => {
    const changed = [vault, password, passkeys, cloud, password, access];

    expect(authStressJobs('pull_request', () => changed, authInventory).map(({ specs }) => specs)).toEqual([
      [access],
      [cloud],
      [passkeys],
      [password],
      [access],
      [cloud],
      [password],
      [access],
      [cloud],
      [password],
    ]);
  });
});
