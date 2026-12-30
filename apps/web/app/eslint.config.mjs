import { configs } from '@nx/eslint-plugin';

import baseConfig, { moduleBoundaryOptions, statementPadding } from '../../../eslint.config.mjs';

export default [
  ...configs['flat/angular'],
  ...configs['flat/angular-template'],
  ...baseConfig,
  {
    files: ['src/app/app.config*.ts'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          ...moduleBoundaryOptions,
          // The app owns session lifecycle and first navigation while the workspace routes load on demand.
          checkDynamicDependenciesExceptions: [
            ...moduleBoundaryOptions.checkDynamicDependenciesExceptions,
            '@nive/web-vault/home/opening/home-opening',
            '@nive/web-vault/home/opening/home-opening-layer',
            '@nive/web-vault/notifications/push-notice/push-notice',
            '@nive/web-vault/notifications/push-preferences',
            '@nive/web-vault/shared/db/http',
            '@nive/web-vault/shared/realtime/browser-realtime-session',
            '@nive/web-vault/shared/storage/local-data',
          ],
        },
      ],
    },
  },
  {
    files: ['src/server.ts', 'src/standalone.ts'],
    settings: { 'import-x/internal-regex': '^@visomi-stack/(?:web-backend-shared|web-shared-observability)(?:/|$)' },
    rules: {
      // The Node executable owns server telemetry; browser application code cannot import backend modules.
      '@nx/enforce-module-boundaries': [
        'error',
        {
          ...moduleBoundaryOptions,
          depConstraints: moduleBoundaryOptions.depConstraints.map((constraint) =>
            constraint.sourceTag === 'scope:web-frontend'
              ? {
                  ...constraint,
                  onlyDependOnLibsWithTags: [
                    'scope:web-frontend',
                    'scope:web-shared',
                    'scope:web-backend',
                    'scope:shared',
                  ],
                }
              : constraint,
          ),
        },
      ],
    },
  },
  {
    files: ['src/**/*.ts', 'standalone.config.ts'],
    rules: {
      '@stylistic/padding-line-between-statements': [
        ...statementPadding,
        {
          blankLine: 'always',
          prev: 'expression',
          next: { selector: 'VariableDeclaration:has(VariableDeclarator > AwaitExpression.init)' },
        },
        { blankLine: 'always', prev: 'multiline-expression', next: 'expression' },
      ],
      '@angular-eslint/prefer-service-decorator': 'error',
      '@angular-eslint/prefer-inject': 'error',
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      '@angular-eslint/prefer-signals': 'error',
      '@angular-eslint/no-async-lifecycle-method': 'error',
      '@angular-eslint/directive-selector': [
        'error',
        {
          type: 'attribute',
          prefix: 'app',
          style: 'camelCase',
        },
      ],
      '@angular-eslint/component-selector': [
        'error',
        {
          type: ['element', 'attribute'],
          prefix: 'app',
          style: 'kebab-case',
        },
      ],
    },
  },
  {
    files: [
      '**/auth/shared/code-entry/code-entry.ts',
      '**/finance/personal/budgets/budgets.ts',
      '**/ui/data/line-chart/line-chart.ts',
      '**/ui/forms/field/field.ts',
      '**/ui/forms/pin-input/pin-input.ts',
      '**/ui/layout/app-shell/app-shell.ts',
      '**/ui/layout/sidebar/sidebar.ts',
      '**/vault/vault-panel/vault-panel.ts',
      '**/vault/vault-unlock/vault-unlock.ts',
    ],
    rules: {
      // Component template APIs use kebab-case while TypeScript members remain camelCase.
      '@angular-eslint/no-input-rename': [
        'error',
        {
          allowedNames: [
            'auto-submit',
            'control-id',
            'description-hidden',
            'labelled-by',
            'described-by',
            'start-label',
            'end-label',
            'manual-error',
            'accept-formatted-paste',
            'accept-spaces',
            'content-id',
            'skip-label',
            'navigation-id',
            'sidebar-compact',
            'rp-id',
            'allow-initialize',
            'imported-period',
          ],
        },
      ],
    },
  },
  {
    files: ['src/**/*.html'],
    rules: {
      '@angular-eslint/template/prefer-control-flow': 'error',
      '@angular-eslint/template/prefer-self-closing-tags': 'error',
      '@angular-eslint/template/conditional-complexity': ['error', { maxComplexity: 4 }],
      '@angular-eslint/template/no-inline-styles': 'error',
    },
  },
];
