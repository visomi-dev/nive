import { expect, it, vi } from 'vitest';

import { createApp } from '../app';

import { vaultSpaceWarningEnabled } from './vault-space-switch';

it('defaults to off and requires an exact switch value at application startup', () => {
  try {
    vi.stubEnv('VAULT_SPACE_WARNING', undefined);
    expect(vaultSpaceWarningEnabled()).toBe(false);
    expect(vaultSpaceWarningEnabled('off')).toBe(false);
    expect(vaultSpaceWarningEnabled('on')).toBe(true);

    vi.stubEnv('VAULT_SPACE_WARNING', '');
    expect(() => createApp()).toThrow('VAULT_SPACE_WARNING must be off or on');
  } finally {
    vi.unstubAllEnvs();
  }
});
