import { CryptoContractError } from '@visomi-stack/shared-db';

import { vaultMessage, vaultWorkspaceNotice } from './vault-messages';

it.each([
  { error: new CryptoContractError('key-invalid'), state: 'corrupt' },
  { error: new CryptoContractError('quota-exceeded'), state: 'quota' },
  { error: new DOMException('Synthetic private diagnostic', 'InvalidStateError'), state: 'unavailable' },
])('shows the $state notice for $error.name', ({ error, state }) => {
  const notice = vaultWorkspaceNotice(error, false, false);

  expect(notice).toBe(vaultMessage(state));
  expect(notice).not.toContain(error.message);
});
