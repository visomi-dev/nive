import { expect, it, vi } from 'vitest';

import { createApp } from '../app';

import { householdBlocksEnabled } from './blocks-switch';

it('defaults to off and refuses to compose an application with an invalid switch value', () => {
  try {
    vi.stubEnv('HOUSEHOLD_BLOCKS', undefined);
    expect(householdBlocksEnabled()).toBe(false);
    expect(householdBlocksEnabled('off')).toBe(false);
    expect(householdBlocksEnabled('on')).toBe(true);

    vi.stubEnv('HOUSEHOLD_BLOCKS', '');
    expect(() => createApp()).toThrow('HOUSEHOLD_BLOCKS must be off or on');
  } finally {
    vi.unstubAllEnvs();
  }
});
