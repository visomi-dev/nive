import { describe, expect, test } from 'vitest';

import { buildImportGraph, type Snapshot } from './import-graph';
import { coverageErrors, type Inventory, planSelection, select, selectionJobs } from './impact';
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
    expect(filesFor(['apps/web/app/auth/src/app/auth/passkeys/sign-in/sign-in.ts'])).toEqual([
      ['none'],
      [authLinks],
      [passkeys],
      ['none'],
      ['none'],
      ['none'],
    ]);
  });

  test('selects only pairing specs for the shared pairing contract', () => {
    expect(filesFor(['libs/shared/db/src/lib/pairing-code-contract.ts'])).toEqual([
      ['none'],
      ['none'],
      [pairing],
      [pairing],
      [pairing],
      ['none'],
    ]);
  });

  test.each([
    'apps/web/app/src/app/db/example-membership.ts',
    'apps/web/api/src/db/membership.ts',
    'libs/backend/db/src/lib/policy-hash.ts',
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

  test('selects runtime and onboarding journeys for a cli-runtime change', () => {
    const selected = [onboarding, runtime];

    expect(filesFor(['apps/cli/runtime/src/main.ts'])).toEqual([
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
    expect(filesFor(['apps/web/app/auth/src/app/auth/password/reset/reset.ts'])).toEqual([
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

  test.each(['privacy', 'terms'])('maps the localized %s page to consent coverage', (page) => {
    const plan = planSelection([`apps/web/site/src/pages/[locale]/${page}/index.astro`]);

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(['@consent']);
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
    expect(filesFor([passkeys, 'libs/shared/db/src/lib/pairing-code-contract.ts', passkeys])).toEqual([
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

function snapshot(contents: Record<string, string>): Snapshot {
  return { files: Object.keys(contents), read: (file) => contents[file] };
}

const ui = 'apps/web/app/src/app/ui/field.ts';
const html = 'apps/web/app/src/app/ui/field.html';
const css = 'apps/web/app/src/app/ui/field.css';
const feature = 'apps/web/app/src/app/db/example-pairing-code.ts';
const appRoutes = 'apps/web/app/src/app/app.routes.ts';
const helper = 'apps/web/app-e2e/auth/support/pairing.ts';
const libraryBarrel = 'libs/backend/shared/src/index.ts';
const uiBarrel = 'apps/web/app/src/app/ui/index.ts';
const sharedField = 'libs/web/frontend/ui/src/lib/field.ts';
const config = JSON.stringify({
  compilerOptions: {
    module: 'esnext',
    moduleResolution: 'bundler',
    paths: {
      '@fixture/ui': [`./${ui}`],
      '@fixture/shared': [`./${libraryBarrel}`],
      '@fixture/shared-ui': [`./${sharedField}`],
    },
  },
});

function graphSelection(file: string, contents: Record<string, string>, head?: Record<string, string>) {
  const before = snapshot({ 'tsconfig.base.json': config, ...contents });
  const after = head ? snapshot({ 'tsconfig.base.json': config, ...head }) : before;

  return planSelection([file], false, {
    before,
    after,
    graphs: () => [...new Set([before, after])].map((version) => buildImportGraph(process.cwd(), version)),
  });
}

describe('static import impact', () => {
  test('selects each area that imports a shared UI library file', () => {
    const plan = graphSelection(sharedField, {
      [sharedField]: 'export class Field {}',
      [feature]: 'import "@fixture/shared-ui";',
      'apps/web/app/auth/src/app/auth/passkeys/sign-in/sign-in.ts': 'import "@fixture/shared-ui";',
      'apps/web/site/src/components/field.ts': 'import "@fixture/shared-ui";',
    });

    expect(plan.full).toBe(false);
    expect(selectionJobs(plan, inventories).map(({ specs }) => specs)).toEqual([
      'none',
      [authLinks],
      [passkeys, pairing],
      [pairing],
      [pairing],
      [site],
    ]);
  });

  test('resolves aliased named bindings across barrel chains and library paths', () => {
    const contents = {
      [ui]: 'export class Field {}',
      [uiBarrel]: 'export { Leaf as Control } from "@fixture/shared"; export { Shell } from "./shell";',
      'apps/web/app/src/app/ui/shell.ts': 'export const Shell = 1;',
      [libraryBarrel]: `import { Control } from "../../../../apps/web/app/src/app/ui"; export { Control as Input };
        export { Field as Leaf } from "../../../../apps/web/app/src/app/ui/field";`,
      [feature]: 'import { Input as PairingInput } from "@fixture/shared";',
      'apps/web/app/src/app/layout-barrel.ts': 'export { Shell } from "./ui";',
      [appRoutes]: 'import * as layout from "./layout-barrel";',
    };
    const plan = graphSelection(ui, contents);

    expect(plan.reasons).toEqual([`tag @pairing via import graph ${ui} -> ${feature}`]);
    expect(graphSelection(libraryBarrel, contents).reasons).toEqual([
      `tag @pairing via import graph ${libraryBarrel} -> ${feature}`,
    ]);
  });

  test.each([
    ['export * from "./field";', 'import { Field } from "./ui";'],
    ['export { Field } from "./field";', 'import * as ui from "./ui";'],
    ['export { Field } from "./field";', 'import "./ui";'],
    ['export { Field } from "./field";', 'void import("./ui");'],
    ['export { Field } from "./field";', 'import { Unknown } from "./ui";'],
    ['export { Field, default } from "./field";', 'import Unknown from "./ui";'],
  ])('keeps file-level edges for %s and %s', (barrelContents, usage) => {
    const plan = graphSelection(ui, {
      [ui]: 'export class Field {}',
      [uiBarrel]: barrelContents,
      [appRoutes]: usage,
    });

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain(`${ui} -> ${uiBarrel} -> ${appRoutes}`);
  });

  test('ignores explicit type-only imports and re-exports', () => {
    const plan = graphSelection(ui, {
      [ui]: 'export class Field {}',
      [uiBarrel]: 'export type { Field } from "./field"; export const Shell = 1;',
      [libraryBarrel]: 'export { type Field } from "../../../../apps/web/app/src/app/ui/field";',
      [feature]: 'import { Field } from "@fixture/ui";',
      [appRoutes]: `import type * as UI from './ui/field'; import { type Field } from './ui/field';
        import { Shell, type Field as FieldType } from './ui'; import '@fixture/shared'; import './ui';`,
    });

    expect(plan.full).toBe(false);
    expect(plan.reasons).toEqual([`tag @pairing via import graph ${ui} -> ${feature}`]);
  });

  test('selects only importing specs via a fixture barrel, including removed edges from the base', () => {
    const barrel = 'apps/web/app-e2e/auth/support/index.ts';
    const plan = graphSelection(
      helper,
      {
        [helper]: 'export const code = 123;',
        [barrel]: 'export * from "./pairing";',
        [pairing]: 'import "./support";',
      },
      { [barrel]: 'export {};', [pairing]: 'import "./support";' },
    );

    expect(plan.full).toBe(false);
    expect([...plan.specs]).toEqual([pairing]);
    expect(plan.reasons).toEqual([`spec ${pairing} via import graph ${helper} -> ${barrel} -> ${pairing}`]);
    expect(
      selectionJobs(plan, inventories)
        .filter(({ browser }) => browser)
        .map(({ specs }) => specs),
    ).toEqual(browserNames.map(() => [pairing]));
  });

  test.each([html, css, ui])('maps %s to a feature via resources, aliases and a literal route mount', (file) => {
    const plan = graphSelection(file, {
      [html]: '<input />',
      [css]: 'input {}',
      [ui]: '@Component({ templateUrl: "./field.html", styleUrls: ["./field.css"] }) class Field {}',
      [feature]: 'import "@fixture/ui";',
      [appRoutes]: 'const route = { loadComponent: () => import("./db/example-pairing-code") };',
    });

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(['@pairing']);
    expect(plan.reasons.join(' ')).toContain(`via import graph ${file}`);
    expect(plan.reasons.join(' ')).toContain(`-> ${feature}`);
  });

  test.each([
    ['import "./missing";', 'unresolved import ./missing'],
    ['import(variable);', 'computed import'],
  ])('falls back for %s', (uncertainImport, reason) => {
    const plan = graphSelection(ui, { [ui]: 'export {};', [feature]: `import "@fixture/ui"; ${uncertainImport}` });

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain(reason);
  });

  test('falls back if an eager path reaches the global route config despite a mapped consumer', () => {
    const plan = graphSelection(ui, {
      [ui]: 'export {};',
      [feature]: 'import "@fixture/ui";',
      [appRoutes]: 'import "./db/example-pairing-code";',
    });

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain(`${ui} -> ${feature} -> ${appRoutes}`);
  });

  test('falls back when no spec or tag is reachable', () => {
    const plan = graphSelection(ui, { [ui]: 'export {};' });

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain('no tagged source or spec');
  });

  test('limits app E2E tsconfig changes to that project', () => {
    const plan = planSelection(['apps/web/app-e2e/tsconfig.json']);

    expect(plan.full).toBe(false);
    expect(selectionJobs(plan, inventories).map(({ specs }) => specs)).toEqual([
      'none',
      'all',
      'all',
      'all',
      'all',
      'none',
    ]);
  });
});

describe('changes that select no E2E specs', () => {
  const integrationSpec = 'apps/web/api/tests/integration/vault.integration.spec.ts';
  const integrationHelper = 'apps/web/api/tests/integration/support/vault.ts';
  const smtpHelper = 'libs/backend/shared/tests/support/smtp.cjs';

  test.each([
    'apps/web/api/README.md',
    'libs/backend/db/README.md',
    'docs/architecture/contracts/persistence-v1.md',
    'docs/reviews/fixtures/example.png',
    '.env.example',
  ])('classifies %s as documentation with an explicit reason', (file) => {
    const plan = planSelection([file]);

    expect(plan.full).toBe(false);
    expect(plan.reasons).toEqual([expect.stringMatching(/^no E2E: rule /)]);
    expect(selectionJobs(plan, inventories).every(({ specs }) => specs === 'none')).toBe(true);
  });

  test('keeps site content, local env and a test Compose file subject to regular rules', () => {
    expect([...planSelection(['apps/web/site/src/content/example.md']).tags]).toContain('@site');
    expect(planSelection(['.env']).full).toBe(true);
    expect(planSelection(['apps/web/api/tests/compose.yaml']).full).toBe(true);
  });

  test.each([
    integrationSpec,
    integrationHelper,
    'libs/web/frontend/db/tests/vault.spec.ts',
    'apps/web/app/src/app/app.spec.ts',
    'apps/web/app/src/app/db/example-pairing-code.spec.ts',
  ])('classifies isolated Vitest files without inheriting source tags or global source rules for %s', (file) => {
    const plan = graphSelection(file, {
      [file]: 'export {};',
      [integrationSpec]: 'import "./support/vault"; void import(runtimeOnly);',
      [integrationHelper]: 'export {};',
    });

    expect(plan.full).toBe(false);
    expect(plan.reasons).toEqual([`no E2E: Vitest-only path ${file} has no production or Playwright importers`]);
    expect(selectionJobs(plan, inventories).every(({ specs }) => specs === 'none')).toBe(true);
  });

  test('follows a Playwright import into a test module to its helper, even when the import is removed', () => {
    const tree = {
      [integrationSpec]: 'export * from "./support/vault";',
      [integrationHelper]: 'export const device = "synthetic";',
    };
    const plan = graphSelection(
      integrationHelper,
      { ...tree, [pairing]: 'import "../../api/tests/integration/vault.integration.spec.ts";' },
      { ...tree, [pairing]: 'export {};' },
    );

    expect(plan.full).toBe(false);
    expect([...plan.specs]).toEqual([pairing]);
    expect(plan.reasons).toEqual([
      `spec ${pairing} via import graph ${integrationHelper} -> ${integrationSpec} -> ${pairing}`,
    ]);
  });

  test('maps an imported test helper to its production consumer', () => {
    const production = 'apps/web/api/src/auth/password/service.ts';
    const plan = graphSelection(integrationHelper, {
      [integrationHelper]: 'export const device = "synthetic";',
      [production]: 'import "../../../tests/integration/support/vault";',
    });

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(['@pwd-auth']);
    expect(plan.reasons).toEqual([`tag @pwd-auth via import graph ${integrationHelper} -> ${production}`]);
  });

  test('follows a Playwright import through a helper outside apps and libs', () => {
    const relay = 'tools/e2e-relay.ts';
    const plan = graphSelection(integrationHelper, {
      [integrationHelper]: 'export const device = "synthetic";',
      [relay]: 'export * from "../apps/web/api/tests/integration/support/vault";',
      [pairing]: 'import "../../../../tools/e2e-relay";',
    });

    expect(plan.full).toBe(false);
    expect([...plan.specs]).toEqual([pairing]);
    expect(plan.reasons.join(' ')).toContain(`${integrationHelper} -> ${relay} -> ${pairing}`);
  });

  test('keeps Playwright support files under a nested tests directory on the existing fallback', () => {
    const e2eSupport = 'apps/web/app-e2e/auth/support/tests/helper.ts';
    const plan = graphSelection(e2eSupport, { [e2eSupport]: 'export {};' });

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain('no tagged source or spec');
  });

  test('keeps the SMTP test helper full-suite when loaded by a Playwright entry point', () => {
    const preload = 'apps/web/api/e2e/support/telemetry-preload.cjs';
    const plan = graphSelection(smtpHelper, {
      [smtpHelper]: 'module.exports = {};',
      [preload]: 'require("../../../../../libs/backend/shared/tests/support/smtp.cjs");',
    });

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain(`${smtpHelper} -> ${preload}`);
  });

  test('requires graph evidence before skipping a test file', () => {
    expect(planSelection([integrationSpec]).full).toBe(true);
    expect(
      graphSelection(integrationSpec, {
        [integrationSpec]: 'export {};',
        [pairing]: 'import(runtimeOnly);',
      }).full,
    ).toBe(true);
  });

  test('the guard accepts explicit rules and rejects unrelated unmapped sources', () => {
    const unknown = 'libs/web/frontend/new/src/unmapped.ts';

    expect(
      coverageErrors([integrationSpec, smtpHelper, 'libs/web/frontend/db/README.md', unknown], inventories),
    ).toEqual([`${unknown} needs an area mapping or an explicit selection rule`]);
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
      'apps/web/site/src/new-area/new-feature.ts needs an area mapping or an explicit selection rule',
      'libs/web/frontend/new/src/index.ts needs an area mapping or an explicit selection rule',
    ]);
  });
});
