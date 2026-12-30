import { expect, test } from 'vitest';

import { authCiGroups } from './auth-groups';
import type { Inventory, Selection } from './impact';
import { suites } from './map';

const browsers = ['auth-chromium', 'auth-firefox', 'auth-webkit'];
const [a, b, c, d, e, exclusive] = ['a', 'b', 'c', 'd', 'e', 'chromium-only'].map(
  (name) => `apps/web/app-e2e/auth/${name}.auth.spec.ts`,
);
const discovered = [a, b, c, d, e, b, e, e].map((file, line) => ({ file, line, tags: [], browsers }));
const inventory: Inventory = {
  suite: suites.find(({ auth }) => auth)!,
  browsers,
  specs: [...discovered, { file: exclusive, line: 1, tags: [], browsers: ['auth-chromium'] }],
};

test('places the heaviest file first and uses the same browser median for unmeasured files', () => {
  const selected = [d, b, c, a, d];
  const job: Selection = { project: inventory.suite.project, browser: 'auth-chromium', specs: selected };
  const durations = {
    'auth-chromium': { [a]: 100, [b]: 20, [c]: 10 },
    'auth-firefox': { [d]: 1000 },
  };

  expect(authCiGroups(job, inventory, durations).map(({ specs }) => specs)).toEqual([[a], [b, c], [d]]);
  expect(
    authCiGroups(
      { ...job, specs: selected.toReversed() },
      { ...inventory, specs: [...inventory.specs].reverse() },
      durations,
    ),
  ).toEqual(authCiGroups(job, inventory, durations));
});

test('uses discovery counts when a browser has no measurements', () => {
  const job: Selection = { project: inventory.suite.project, browser: 'auth-webkit', specs: [a, b, c, d, e] };

  expect(authCiGroups(job, inventory, { 'auth-chromium': { [a]: 100 } }).map(({ specs }) => specs)).toEqual([
    [e],
    [b, d],
    [a, c],
  ]);
});

test.each(browsers)('assigns every %s file to one group and respects browser coverage', (browser) => {
  const jobs = authCiGroups({ project: inventory.suite.project, browser, specs: 'all' }, inventory, {});
  const expected = browser === 'auth-chromium' ? [a, b, c, d, e, exclusive] : [a, b, c, d, e];

  expect(jobs.map(({ group }) => group)).toEqual(['1/3', '2/3', '3/3']);
  expect(jobs.flatMap(({ specs }) => specs).sort()).toEqual(expected.sort());
});

test('omits empty groups and emits no jobs for an empty selection', () => {
  const job: Selection = { project: inventory.suite.project, browser: 'auth-firefox', specs: [a, b, exclusive] };
  const durations = { 'auth-firefox': { [a]: 0, [b]: 0 } };

  expect(authCiGroups(job, inventory, durations)).toEqual([
    { ...job, specs: [a], group: '1/3' },
    { ...job, specs: [b], group: '2/3' },
  ]);
  expect(authCiGroups({ ...job, specs: 'none' }, inventory, {})).toEqual([]);
});
