import playwright from 'eslint-plugin-playwright';

import baseConfig from '../../../../eslint.config.mjs';

export default [
  playwright.configs['flat/recommended'],
  ...baseConfig,
  {
    files: ['auth/support/journey-telemetry.ts'],
    // Classify the capture's workspace imports consistently from both ESLint working directories.
    settings: { 'import-x/internal-regex': '^@visomi-stack/web-(backend-shared|shared-observability)$' },
  },
  {
    files: ['**/*.ts', '**/*.js'],
    // Override or add rules here
    rules: {},
  },
];
