import { describe, expect, test } from 'vitest';

import { coverageErrors, type Inventory, select } from './impact';
import { suites } from './map';

const authLinks = 'apps/web/app-e2e/src/auth-links.spec.ts';
const access = 'apps/web/app-e2e/auth/access.auth.spec.ts';
const runtime = 'apps/web/app-e2e/auth/runtime-vault.auth.spec.ts';
const onboarding = 'apps/web/app-e2e/auth/onboarding-agent.auth.spec.ts';
const pairing = 'apps/web/app-e2e/auth/vault-pairing.auth.spec.ts';
const passkeys = 'apps/web/app-e2e/auth/passkeys.auth.spec.ts';
const password = 'apps/web/app-e2e/auth/password-confirmation.auth.spec.ts';
const vault = 'apps/web/app-e2e/auth/vault-demo.auth.spec.ts';
const api = 'apps/web/api/e2e/authentication.e2e.spec.ts';
const site = 'apps/web/site/e2e/website.spec.ts';
const browserNames = ['auth-chromium', 'auth-firefox', 'auth-webkit'];

const inventories: Inventory[] = [
  { suite: suites[0], browsers: ['api'], specs: [{ file: api, line: 4, tags: ['@pwd-auth'], browsers: ['api'] }] },
  {
    suite: suites[1],
    browsers: ['angular-chromium'],
    specs: [{ file: authLinks, line: 1, tags: ['@sign-in'], browsers: ['angular-chromium'] }],
  },
  {
    suite: suites[2],
    browsers: browserNames,
    specs: [
      { file: vault, line: 1, tags: ['@vault-setup'], browsers: browserNames },
      { file: pairing, line: 1, tags: ['@pairing'], browsers: browserNames },
      { file: runtime, line: 1, tags: ['@runtime'], browsers: browserNames },
      { file: onboarding, line: 1, tags: ['@onboarding-agent'], browsers: browserNames },
      { file: password, line: 1, tags: ['@pwd-auth'], browsers: browserNames },
      { file: access, line: 1, tags: ['@pwd-reset'], browsers: browserNames },
      { file: passkeys, line: 1, tags: ['@sign-in', '@passkeys'], browsers: ['auth-chromium'] },
      { file: passkeys, line: 7, tags: ['@sign-in'], browsers: ['auth-chromium'] },
    ],
  },
  {
    suite: suites[4],
    browsers: ['astro'],
    specs: [{ file: site, line: 1, tags: ['@site-pages'], browsers: ['astro'] }],
  },
];

function filesFor(changed: string[]): string[][] {
  return select(changed, inventories).map(({ specs }) => (Array.isArray(specs) ? specs : [specs]));
}

describe('E2E selection', () => {
  test('selects and deduplicates sign-in specs only on browsers that discover them', () => {
    expect(filesFor(['apps/web/app/src/app/auth/passkeys/sign-in/sign-in.ts'])).toEqual([
      ['none'],
      [authLinks],
      [passkeys],
      ['none'],
      ['none'],
      ['none'],
    ]);
  });

  test.each([
    ['apps/web/app/src/app/db/example-pairing-code.ts', pairing],
    ['libs/shared/db/src/lib/pairing-code-contract.ts', pairing],
  ])('selects only the feature served by %s', (file, spec) => {
    expect(filesFor([file])).toEqual([['none'], ['none'], [spec], [spec], [spec], ['none']]);
  });

  test.each([
    'apps/web/app/src/app/db/example-membership.ts',
    'apps/web/api/src/db/membership.ts',
    'libs/web/frontend/db/src/lib/crypto/cipher.ts',
    'libs/web/frontend/db/src/storage.ts',
  ])('selects vault consumers using %s', (file) => {
    expect(filesFor([file])).toEqual([
      ['none'],
      ['none'],
      [onboarding, runtime, vault, pairing],
      [onboarding, runtime, vault, pairing],
      [onboarding, runtime, vault, pairing],
      ['none'],
    ]);
  });

  test('selects runtime and onboarding journeys for a personal-runtime change', () => {
    const selected = [onboarding, runtime];

    expect(filesFor(['apps/personal-runtime/src/main.ts'])).toEqual([
      ['none'],
      ['none'],
      selected,
      selected,
      selected,
      ['none'],
    ]);
  });

  test('selects password specs across the API and browser suites', () => {
    expect(filesFor(['apps/web/api/src/auth/password/service.ts'])).toEqual([
      [api],
      ['none'],
      [password],
      [password],
      [password],
      ['none'],
    ]);
  });

  test('selects password reset specs across the auth browser suites', () => {
    expect(filesFor(['apps/web/app/src/app/auth/password/reset/reset.ts'])).toEqual([
      ['none'],
      ['none'],
      [access],
      [access],
      [access],
      ['none'],
    ]);
  });

  test('selects the public site spec for a localized page', () => {
    expect(filesFor(['apps/web/site/src/pages/[locale]/index.astro'])).toEqual([
      ['none'],
      ['none'],
      ['none'],
      ['none'],
      ['none'],
      [site],
    ]);
  });

  test.each([
    'apps/web/app/src/app/ui/button/button.ts',
    'pnpm-lock.yaml',
    'libs/web/frontend/db/tsconfig.json',
    'apps/web/app-e2e/auth/support/fixtures.ts',
    'apps/web/site/playwright.config.mts',
    'apps/web/app/src/app/auth/new-area/new-feature.ts',
    'apps/web/app/src/app/db/new-area/new-feature.ts',
    'libs/web/frontend/db/src/lib/new-area/new-feature.ts',
  ])('runs every eligible suite when %s changes', (file) => {
    expect(filesFor([passkeys, file]).flat()).toEqual(Array<string>(6).fill('all'));
  });

  test('selects changed spec files directly and unions them with source impact', () => {
    expect(filesFor([passkeys])).toEqual([['none'], ['none'], [passkeys], ['none'], ['none'], ['none']]);
    expect(filesFor([passkeys, 'apps/web/app/src/app/db/example-pairing-code.ts', passkeys])).toEqual([
      ['none'],
      ['none'],
      [passkeys, pairing],
      [pairing],
      [pairing],
      ['none'],
    ]);
  });

  test('omits deleted specs and empty diffs and allows a full run', () => {
    expect(filesFor([]).flat()).toEqual(Array<string>(6).fill('none'));
    expect(filesFor(['apps/web/site/e2e/deleted.spec.ts'])).toEqual(filesFor([]));
    expect(select([], inventories, true).every(({ specs }) => specs === 'all')).toBe(true);
  });
});

describe('E2E impact coverage', () => {
  test('accepts covered source and discovered specs', () => {
    expect(
      coverageErrors([passkeys, 'apps/web/app/src/app/ui/element.ts', 'libs/shared/db/src/index.ts'], inventories),
    ).toEqual([]);
  });

  test('checks distinct area tags across all the tests in a spec file', () => {
    const specs = [
      { file: passkeys, line: 1, tags: ['@passkeys', '@sign-in'], browsers: browserNames },
      { file: passkeys, line: 7, tags: ['@passkeys', '@sign-up'], browsers: browserNames },
    ];
    const suite = inventories[2];

    expect(coverageErrors([passkeys], [{ ...suite, specs }])).toEqual([]);

    const additionalTest = { file: passkeys, line: 13, tags: ['@session'], browsers: browserNames };

    expect(coverageErrors([passkeys], [{ ...suite, specs: [...specs, additionalTest] }])).toEqual([
      `${passkeys} has more than 3 area tags outside its allowlist (@passkeys, @session, @sign-in, @sign-up)`,
    ]);
  });

  test('accepts only the reviewed additional tags for a cross-feature file', () => {
    const suite = inventories[2];
    const spec = {
      file: access,
      line: 1,
      tags: ['@sign-in', '@sign-up', '@pwd-auth', '@session'],
      browsers: browserNames,
    };

    expect(coverageErrors([access], [{ ...suite, specs: [spec] }])).toEqual([]);
    expect(coverageErrors([access], [{ ...suite, specs: [{ ...spec, tags: [...spec.tags, '@runtime'] }] }])).toEqual([
      `${access} has more than 3 area tags outside its allowlist (@pwd-auth, @runtime, @session, @sign-in, @sign-up)`,
    ]);
  });

  test('reports untagged tests, unknown tags, undiscovered specs and unmapped source', () => {
    expect(
      coverageErrors(
        [site, 'libs/web/frontend/new/src/index.ts', 'apps/web/site/src/new-area/new-feature.ts'],
        [
          {
            ...inventories[1],
            specs: [
              { file: authLinks, line: 1, tags: [], browsers: [] },
              { file: authLinks, line: 5, tags: ['@sign-in', '@unknown'], browsers: [] },
            ],
          },
        ],
      ),
    ).toEqual([
      `${authLinks}:1 needs an area tag`,
      `${authLinks}:5 has unknown area tag @unknown`,
      `${site} is missing from Playwright discovery`,
      'apps/web/site/src/new-area/new-feature.ts needs an area mapping or runAll rule',
      'libs/web/frontend/new/src/index.ts needs an area mapping or runAll rule',
    ]);
  });
});
