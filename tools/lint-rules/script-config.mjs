export const scriptFiles = [
  '**/*.ts',
  '**/*.tsx',
  '**/*.cts',
  '**/*.mts',
  '**/*.js',
  '**/*.jsx',
  '**/*.cjs',
  '**/*.mjs',
];

const standaloneTypeScript = [
  '.railway/railway.ts',
  'apps/cli/runtime/rolldown.config.ts',
  'apps/web/api/rolldown.config.ts',
  'apps/web/app/account/standalone.config.ts',
  'apps/web/app/auth/standalone.config.ts',
  'apps/web/app/vault/standalone.config.ts',
  'apps/web/gateway/rolldown.config.ts',
  'apps/web/realtime/rolldown.config.ts',
  'libs/backend/db/drizzle.config.ts',
  'libs/backend/shared/tools/mail/build-templates.ts',
  'vitest.config.mts',
];

export function scriptLintConfig(tsconfigRootDir) {
  return [
    {
      files: scriptFiles,
      ignores: ['**/*.spec.*', '**/*.test.*', '**/app/e2e/**'],
      rules: { 'max-nested-callbacks': ['error', 3] },
    },
    {
      files: ['**/*.{ts,tsx,cts,mts}'],
      languageOptions: {
        parserOptions: {
          tsconfigRootDir,
          // Keep the project service enabled for standalone entry points with no owning TSConfig.
          projectService: { allowDefaultProject: standaloneTypeScript, defaultProject: 'tsconfig.base.json' },
        },
      },
      rules: {
        '@typescript-eslint/no-floating-promises': 'error',
        '@typescript-eslint/no-misused-promises': 'error',
        '@typescript-eslint/only-throw-error': 'error',
        '@typescript-eslint/no-deprecated': 'error',
        '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
        '@typescript-eslint/prefer-nullish-coalescing': 'error',
        '@typescript-eslint/prefer-optional-chain': 'error',
        '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      },
    },
  ];
}
