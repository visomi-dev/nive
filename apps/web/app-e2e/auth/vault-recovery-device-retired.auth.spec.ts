import { test } from './support/fixtures';
import { revokePinDevice } from './support/vault-device-revocation';

test(
  'revokes a PIN device and recovers and pairs across signed generations (I no longer use it)',
  { tag: ['@recovery', '@pairing'] },
  revokePinDevice('I no longer use it'),
);
