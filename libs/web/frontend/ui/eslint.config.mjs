import { processInlineTemplates, templatePlugin, tsPlugin } from 'angular-eslint';

import baseConfig from '../../../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    files: ['**/*.ts'],
    plugins: { '@angular-eslint': tsPlugin },
    processor: processInlineTemplates,
    rules: {
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      '@angular-eslint/prefer-signals': 'error',
      '@angular-eslint/no-async-lifecycle-method': 'error',
    },
  },
  {
    files: ['**/*.html'],
    plugins: { '@angular-eslint/template': templatePlugin },
    rules: {
      '@angular-eslint/template/prefer-control-flow': 'error',
      '@angular-eslint/template/prefer-self-closing-tags': 'error',
      '@angular-eslint/template/conditional-complexity': ['error', { maxComplexity: 4 }],
      '@angular-eslint/template/no-inline-styles': 'error',
    },
  },
];
