import { test } from './support/fixtures';
import { revokePinDevice } from './support/vault-device-revocation';

test(
  'revokes a PIN device and recovers and pairs across signed generations (It was lost or stolen)',
  { tag: ['@recovery', '@pairing'] },
  revokePinDevice('It was lost or stolen'),
);
