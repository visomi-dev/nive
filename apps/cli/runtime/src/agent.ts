import { accountOrigin } from './account-client';
import { runtimeDirectory } from './private-path';
import { systemKeychain } from './vault-keychain';
import { startVaultSocket } from './vault-socket';

delete process.env['DEBUG'];

if (process.platform !== 'win32') {
  process.umask(0o177);
}

const directory = runtimeDirectory();
const origin = process.env['NIVE_WEB_ORIGIN'] ?? '';

void Promise.resolve()
  .then(() => startVaultSocket(directory, accountOrigin(origin), systemKeychain(directory)))
  .then((stop) => {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  })
  .catch(() => {
    process.exitCode = 1;
  });
