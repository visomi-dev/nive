import baseConfig, { moduleBoundaryOptions } from '../../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    files: ['src/lib/encoding.ts'],
    rules: {
      // Rolldown includes the imported shared encoding validators in the standalone ESM build.
      '@nx/enforce-module-boundaries': ['error', { ...moduleBoundaryOptions, enforceBuildableLibDependency: false }],
    },
  },
];
