import { accountOrigin } from './account-client';
import { systemKeychain } from './vault-keychain';
import { startVaultSocket } from './vault-socket';

delete process.env['DEBUG'];
process.umask(0o177);

const directory = process.env['NIVE_RUNTIME_DIR'] ?? '';
const origin = process.env['NIVE_WEB_ORIGIN'] ?? '';

void Promise.resolve()
  .then(() => startVaultSocket(directory, accountOrigin(origin), systemKeychain))
  .then((stop) => {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  })
  .catch(() => {
    process.exitCode = 1;
  });
