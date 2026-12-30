import { fileURLToPath } from 'node:url';

import { nxE2EPreset } from '@nx/playwright/preset';

/** @type {typeof nxE2EPreset} */
export function e2ePreset(config, options) {
  const preset = nxE2EPreset(config, options);

  if (process.env['E2E_TIMINGS_FILE']) {
    preset.reporter.push([fileURLToPath(new URL('./duration-reporter.ts', import.meta.url))]);
  }

  return preset;
}
