import type { BackupObjects } from '@visomi-stack/backend-db';
import { createPrivateObjects, ObjectStorageError } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';

async function backup<T>(operation: () => Promise<T>) {
  try {
    const result = await operation();

    return result;
  } catch (error) {
    if (error instanceof ObjectStorageError) {
      throw new HttpError(503, 'vault_backup_unavailable');
    }

    throw error;
  }
}

export function createBackupObjects(environment: NodeJS.ProcessEnv): BackupObjects | undefined {
  const objects = createPrivateObjects(environment);

  if (!objects) {
    return undefined;
  }

  return {
    delete: (key, signal) => backup(() => objects.delete(key, signal)),
    put: (key, body) =>
      backup(async () => {
        const written = await objects.put(key, body);

        if (!written) {
          throw new ObjectStorageError();
        }
      }),
    get: (key, bytes) =>
      backup(async () => {
        const body = await objects.get(key, bytes);

        return body.toString('utf8');
      }),
    // Native fetch owns its connections.
    close: () => undefined,
  };
}
