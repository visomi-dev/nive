import { expect, it } from 'vitest';

import { frozenVaultPolicy, requireVaultPolicy, retainedVaultPolicy } from './vault-product';

it('leaves ordinary policy admission and the existing mismatch response in place', () => {
  expect(() => requireVaultPolicy('current', 'current')).not.toThrow();
  expect(() => requireVaultPolicy('old', 'current')).toThrow(
    expect.objectContaining({ status: 409, code: 'policy_migration_required' }),
  );
});

it('pauses frozen and retained scopes with distinct retryable responses', () => {
  expect(() => requireVaultPolicy(frozenVaultPolicy, 'current')).toThrow(
    expect.objectContaining({ status: 425, code: 'policy_migration_required' }),
  );
  expect(() => requireVaultPolicy(retainedVaultPolicy, 'current')).toThrow(
    expect.objectContaining({ status: 425, code: 'vault_migration_retained' }),
  );
});
