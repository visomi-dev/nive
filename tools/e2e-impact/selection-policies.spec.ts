import { parseTemplate } from 'astro-eslint-parser';
import { describe, expect, test } from 'vitest';

import { buildImportGraph, type Snapshot } from './import-graph';
import { planSelection, type Suite } from './impact';

const helper = 'libs/development/testing/src/lib/authenticator.ts';
const inheritedApi = 'apps/web/api/e2e/inherited-authentication.e2e.spec.ts';
const config = JSON.stringify({
  compilerOptions: {
    module: 'esnext',
    moduleResolution: 'bundler',
    paths: { '@fixture/testing': [`./${helper}`] },
  },
});

function select(file: string, sources: Record<string, string>) {
  const contents: Record<string, string> = { 'tsconfig.base.json': config, ...sources };
  const snapshot: Snapshot = { files: Object.keys(contents), read: (path) => contents[path] };

  return planSelection([file], false, {
    before: snapshot,
    after: snapshot,
    graphs: () => [buildImportGraph(process.cwd(), snapshot, parseTemplate)],
  });
}

describe('selection rules for startup specs and lint configuration', () => {
  test.each([
    'apps/web/realtime/src/app.spec.ts',
    'apps/web/realtime/src/devices/approval.spec.ts',
    'apps/web/app/src/main.spec.ts',
    'apps/web/playwright.config.spec.ts',
  ])('omits a colocated unit spec without runtime importers at %s', (file) => {
    const plan = select(file, { [file]: 'export {};' });

    expect(plan.full).toBe(false);
    expect(plan.reasons.join(' ')).toContain('no production or Playwright importers');
  });

  test('checks the actual importer of a startup-named unit spec', () => {
    const unit = 'apps/web/realtime/src/app.spec.ts';
    const smoke = 'apps/web/api/e2e/app-boundary.spec.ts';
    const plan = select(unit, {
      [unit]: 'export const example = 1;',
      [smoke]: 'import { example } from "../../realtime/src/app.spec";',
    });

    expect(plan.full).toBe(false);
    expect(plan.reasons).toEqual([`spec ${smoke} via import graph ${unit} -> ${smoke}`]);
  });

  test.each(['apps/web/app/eslint.config.mjs', 'libs/backend/db/eslint.config.mjs', 'eslint.config.mjs'])(
    'omits flat lint configuration at %s',
    (file) => {
      const plan = planSelection([file]);

      expect(plan.full).toBe(false);
      expect(plan.reasons.join(' ')).toContain('no E2E:');
    },
  );

  test.each([
    'tools/lint-rules/workspace-plugin.mjs',
    'tools/deployment/smoke.mjs',
    'tools/deployment/container.sh',
    'tools/deployment/close-account.mjs',
    'tools/deployment/data-operation-storage.mjs',
    'tools/deployment/jaeger-check.mjs',
    'tools/deployment/telemetry-report.mjs',
    'libs/backend/db/src/assistant-job-policy.ts',
  ])('leaves %s to its own checks', (file) => {
    const plan = planSelection([file]);

    expect(plan.full).toBe(false);
    expect(plan.reasons).toEqual([expect.stringContaining('no E2E:')]);
  });

  test('keeps unclassified deployment scripts conservative', () => {
    expect(planSelection(['tools/deployment/new-tool.mjs']).full).toBe(true);
  });
});

describe('Nx project config changes', () => {
  test.each<[string, Suite['project'][]]>([
    ['apps/web/app-e2e/project.json', ['web-app-e2e']],
    ['apps/web/gateway/project.json', ['web-app-e2e', 'web-gateway', 'web-site']],
    ['libs/web/frontend/ui/project.json', ['web-app-e2e', 'web-gateway', 'web-site']],
    ['libs/shared/finance/project.json', []],
  ])('uses the config-specific Nx affected list for %s', (file, projects) => {
    const apiSpec = 'apps/web/api/e2e/authentication.e2e.spec.ts';
    const snapshot: Snapshot = { files: [], read: () => undefined };
    const plan = planSelection([file, apiSpec], false, {
      before: snapshot,
      after: snapshot,
      graphs: () => [],
      affectedProjects: (files) => {
        expect(files).toEqual([file]);

        return projects;
      },
    });

    expect(plan.full).toBe(false);
    expect([...plan.projects]).toEqual(projects);
    expect([...plan.specs]).toEqual([apiSpec]);
  });

  test('falls back to all suites without a project list', () => {
    expect(planSelection(['apps/web/gateway/project.json'])).toMatchObject({ full: true, allProjects: true });
  });

  test.each(['.github/workflows/ci.yml', 'pnpm-lock.yaml', 'nx.json', 'tsconfig.base.json', '.postcssrc.json'])(
    'keeps full workspace selection for %s',
    (file) => {
      expect(planSelection([file])).toMatchObject({ full: true, allProjects: true });
    },
  );

  test('keeps manual mode full even with no changed files', () => {
    expect(planSelection([], true)).toMatchObject({ full: true, allProjects: true });
  });
});

describe('dynamic import paths', () => {
  const pairingFixture = 'apps/web/app-e2e/auth/support/pairing.ts';
  const pairing = 'apps/web/app-e2e/auth/vault-pairing.auth.spec.ts';
  const passkeys = 'apps/web/app-e2e/auth/passkeys.auth.spec.ts';
  const access = 'apps/web/app-e2e/auth/access.auth.spec.ts';
  const feature = 'apps/web/app/src/app/db/example-pairing-code.ts';
  const sharedField = 'libs/web/frontend/ui/src/lib/field.ts';

  test.each(['', '.href'])('follows a literal file URL with suffix %j', (suffix) => {
    const plan = select(pairingFixture, {
      [pairingFixture]: 'export {};',
      [pairing]: `void import(new URL("support/pairing.ts?fixture#exports", import.meta.url)${suffix});`,
      [passkeys]: 'export {};',
    });

    expect(plan.full).toBe(false);
    expect([...plan.specs]).toEqual([pairing]);
  });

  test('follows a literal file URL in Astro frontmatter', () => {
    const plan = select(sharedField, {
      [sharedField]: 'export {};',
      'apps/web/site/src/components/field.astro':
        '---\nawait import(new URL("../../../../../libs/web/frontend/ui/src/lib/field.ts", import.meta.url).href);\n---\n<div />',
    });

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(['@site', '@site-pages']);
  });

  test.each([
    'import(variable);',
    'import(new URL(variable, import.meta.url).href);',
    'import(new URL("./fixture.ts", variable).href);',
  ])('runs all projects when a changed feature could be the target of %s', (expression) => {
    // There is no static edge to the changed file, which normally selects only @pairing.
    const plan = select(feature, {
      [feature]: 'export {};',
      [access]: expression,
    });

    expect(plan).toMatchObject({ full: true, allProjects: true });
    expect(plan.reasons).toEqual([expect.stringContaining(`computed import in ${access}`)]);
  });

  test('checks a computed import in the local harness when a CI spec imports it', () => {
    const localConfig = 'apps/web/app-e2e/playwright.local.config.mts';
    const sources = { [feature]: 'export {};', [localConfig]: 'void import(variable);' };
    const localPlan = select(feature, sources);

    expect(localPlan.full).toBe(false);
    expect([...localPlan.tags]).toEqual(['@pairing']);

    const plan = select(feature, { ...sources, [access]: 'import "../playwright.local.config.mts";' });

    expect(plan).toMatchObject({ full: true, allProjects: true });
    expect(plan.reasons).toEqual([expect.stringContaining(`computed import in ${localConfig}`)]);
  });
});

describe('compiled API import in the inherited authentication spec', () => {
  test('reaches the spec through its helpers while leaving the compiled build to Nx', () => {
    const plan = select(helper, {
      [helper]: 'export function authenticator() {}',
      [inheritedApi]: `import { authenticator } from '@fixture/testing';
        require(resolve(__dirname, '../../../../dist/apps/web/api/app'));`,
    });

    expect(plan.full).toBe(false);
    expect(plan.reasons).toEqual([`spec ${inheritedApi} via import graph ${helper} -> ${inheritedApi}`]);
  });

  test.each(['__dirname, implementation', "__dirname, '../../../../dist/apps/web/api/app', implementation"])(
    'fails closed for a different computed require in the same spec (%s)',
    (argumentsText) => {
      const plan = select(helper, {
        [helper]: 'export function authenticator() {}',
        [inheritedApi]: `import { authenticator } from '@fixture/testing'; require(resolve(${argumentsText}));`,
      });

      expect(plan.full).toBe(true);
      expect(plan.reasons.join(' ')).toContain(`computed import in ${inheritedApi}`);
    },
  );
});

describe('Nive auth suite inputs', () => {
  test.each([
    'libs/shared/assistant-job-format/src/index.ts',
    'libs/shared/assistant-job-format/src/lib/vault-record.ts',
    'libs/shared/assistant-job-format/fixtures/format-v1.json',
  ])('selects the same vault E2E areas as the consumer for %s', (file) => {
    const plan = planSelection([file]);
    const consumer = planSelection(['libs/web/frontend/db/src/lib/vault/assistant-job-key.ts']);

    expect(plan.full).toBe(false);
    expect(plan.tags).toEqual(consumer.tags);
  });

  test.each([
    'apps/web/api/src/db/recovery-copies.ts',
    'apps/web/api/src/db/recovery-replacement.ts',
    'libs/shared/db/src/lib/recovery-copy.ts',
    'libs/web/frontend/db/src/lib/vault/recovery-copy.ts',
    'libs/web/frontend/db/src/lib/vault/recovery-phrase.ts',
  ])('selects recovery and its vault consumers for %s', (file) => {
    const plan = planSelection([file]);

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(
      expect.arrayContaining(['@recovery', '@vault-setup', '@pairing', '@household', '@runtime']),
    );
  });

  test.each(['runtime.ts', 'runtime-network.ts', 'runtime-revoke-diagnostics.ts'])(
    'follows %s into importing runtime specs',
    (changed) => {
      const fixture = 'apps/web/app-e2e/auth/support/runtime.ts';
      const network = 'apps/web/app-e2e/auth/support/runtime-network.ts';
      const diagnostics = 'apps/web/app-e2e/auth/support/runtime-revoke-diagnostics.ts';
      const auth = 'apps/web/app-e2e/auth/';
      const onboarding = `${auth}onboarding-agent.auth.spec.ts`;
      const vault = `${auth}runtime-vault.auth.spec.ts`;
      const plan = select(`${auth}support/${changed}`, {
        [fixture]: 'export function runtime() {}',
        [network]: 'void import(new URL("./runtime-revoke-diagnostics.ts", import.meta.url).href);',
        [diagnostics]: 'export {};',
        [onboarding]: 'import { runtime } from "./support/runtime";',
        [vault]: 'import { runtime } from "./support/runtime";',
        [`${auth}access.auth.spec.ts`]: 'export {};',
      });

      expect(plan.full).toBe(false);
      expect([...plan.specs].sort()).toEqual([onboarding, vault]);
    },
  );

  test('selects the Playwright projects and runtime specs that preload loopback origins', () => {
    const loopback = 'libs/development/testing/src/loopback-origins.cjs';
    const runtimeLogin = 'apps/web/app-e2e/auth/runtime-login.auth.spec.ts';
    const runtimeVault = 'apps/web/app-e2e/auth/runtime-vault.auth.spec.ts';
    const preload = 'import "../../../libs/development/testing/src/loopback-origins.cjs";';
    const plan = select(loopback, {
      [loopback]: 'module.exports = {};',
      'apps/web/app-e2e/playwright.config.mts': preload,
      'apps/web/gateway/playwright.config.mts': preload,
      'apps/web/site/playwright.config.mts': preload,
      'apps/web/api/playwright.config.mts': 'export {};',
      [runtimeLogin]: 'export {};',
      [runtimeVault]: 'import "./support/runtime";',
      'apps/web/app-e2e/auth/support/runtime.ts': 'export {};',
      'apps/web/app-e2e/auth/support/runtime-network.ts':
        'void import(new URL("../../../../../libs/development/testing/src/loopback-origins.cjs", import.meta.url));',
    });

    expect(plan.full).toBe(false);
    expect([...plan.projects].sort()).toEqual(['web-app-e2e', 'web-gateway', 'web-site']);
    expect([...plan.specs].sort()).toEqual([runtimeLogin, runtimeVault]);
  });

  test.each([
    ['apps/cli/runtime/src/vault-ledger.ts', ['@runtime', '@onboarding-agent', '@personal-import']],
    [
      'libs/shared/finance/src/lib/ledger.ts',
      ['@personal', '@personal-import', '@runtime', '@onboarding-agent', '@pairing'],
    ],
    ['docs/fixtures/personal-import/statement.csv', ['@personal-import', '@pairing']],
  ] as const)('keeps area mappings for %s', (file, tags) => {
    const plan = planSelection([file]);

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(tags);
  });
});

describe('vault space and history', () => {
  test.each([
    ['apps/web/app/vault/src/app/db/vault-space-notices.ts', ['@vault-space']],
    ['apps/web/app/vault/src/app/db/vault-space-usage-request.ts', ['@vault-space']],
    ['apps/web/app/vault/src/app/shared/vault/space-notice/space-notice.ts', ['@vault-space']],
    ['apps/web/app/vault/src/app/shared/vault/space-notice/space-notice.html', ['@vault-space']],
    ['apps/cli/runtime/src/vault-space-status.ts', ['@vault-status']],
    ['apps/web/api/src/db/vault-space-switch.ts', ['@vault-space', '@vault-status']],
    ['apps/web/api/src/db/vault-space-usage.ts', ['@vault-space', '@vault-status']],
    ['libs/shared/db/src/lib/vault-space-usage.ts', ['@vault-space', '@vault-status']],
  ] as const)('limits %s to the usage and status journeys that exercise it', (file, tags) => {
    const plan = planSelection([file]);

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual(tags);
  });

  test.each([
    'apps/web/api/src/db/vault-history-cleanup.ts',
    'apps/web/api/src/db/vault-history-switch.ts',
    'apps/web/gateway/src/history-cleanup.ts',
  ])('leaves background cleanup at %s to its integration and lifecycle tests', (file) => {
    const plan = planSelection([file]);

    expect(plan.full).toBe(false);
    expect([...plan.tags]).toEqual([]);
    expect([...plan.specs]).toEqual([]);
    expect(plan.reasons).toEqual([expect.stringContaining('no E2E:')]);
  });
});
