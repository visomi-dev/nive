import { HttpErrorResponse } from '@angular/common/http';
import { CryptoContractError, VaultError } from '@visomi-stack/shared-db';

import { vaultMessage, vaultWorkspaceNotice } from './vault-messages';

it('tells someone opening an older vault to keep their recovery material', () => {
  const error = new HttpErrorResponse({ status: 409, error: { error: 'policy_migration_required' } });

  expect(vaultWorkspaceNotice(error, true, false)).toContain('keep your encrypted copies and recovery keys');
});

it.each([
  { error: new CryptoContractError('key-invalid'), state: 'corrupt' },
  { error: new CryptoContractError('quota-exceeded'), state: 'quota' },
  { error: new DOMException('Synthetic private diagnostic', 'InvalidStateError'), state: 'unavailable' },
])('shows the $state notice for $error.name', ({ error, state }) => {
  const notice = vaultWorkspaceNotice(error, false, false);

  expect(notice).toBe(vaultMessage(state));
  expect(notice).not.toContain(error.message);
});

it('only suggests a passkey after a rejected PIN when the vault already has a primary passkey', () => {
  const error = new VaultError('pin-retry');

  expect(vaultWorkspaceNotice(error, true, false, 'pin-argon2id')).toBe(
    'This PIN didn’t unlock your vault. Check it and try again.',
  );

  expect(vaultWorkspaceNotice(error, true, false, 'passkey-prf')).toBe(
    'That PIN didn’t unlock the vault. Try again or use your passkey.',
  );
});
