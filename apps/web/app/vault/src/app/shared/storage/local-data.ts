// Increase only for an approved destructive cutover, with an explicit inventory of retired names.
// Update the generation in app-shell-worker.js at the same time.
export const localDataGeneration = 1;
const generationKey = 'nive:local-data-generation';

export function vaultStorageKey(key: string): string {
  return `nive:g${localDataGeneration}:${key}`;
}

const legacyVaultDatabase = /^visomi-(?:vault|sync):[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
const legacyLocalKeys =
  /^(?:nive:(?:offline-eligibility|passkey-used|vault-rp-id)$|nive:(?:welcome|replace-passkey|personal-workspace|revoked-personal-device|recovery-deferral|combined-prf:v1):|visomi\.vault-pairing\.v1:)/;
const legacyTabKeys =
  /^(?:nive:(?:combined-registration:v1|combined-email:v1|passkey-recovery-email|household-invite|personal-return)$|nive:(?:combined-signup-pin|quick-expense|pin-reset-return):|vault-recovery-enrollment:)/;

function removeLegacyKeys(storage: Storage, names: RegExp): void {
  for (const key of Object.keys(storage)) {
    if (names.test(key)) {
      storage.removeItem(key);
    }
  }
}

function deleteDatabase(factory: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.deleteDatabase(name);

    // A blocked request is still pending. The old connection closes on versionchange.
    request.onsuccess = () => resolve();
    request.onerror = () => reject();
  });
}

export function retireWebStorage(view: Window): void {
  for (const [storage, keys] of [
    ['localStorage', legacyLocalKeys],
    ['sessionStorage', legacyTabKeys],
  ] as const) {
    try {
      removeLegacyKeys(view[storage], keys);
    } catch {
      // Each store can be unavailable independently. Current readers use generation-qualified keys.
    }
  }
}

export async function retireIndexedDb(view: Window): Promise<void> {
  const reset = async () => {
    const storage = view.localStorage;
    const generation = Number(storage.getItem(generationKey));

    if (Number.isSafeInteger(generation) && generation >= localDataGeneration) {
      return;
    }

    const factory = view.indexedDB;

    if (factory) {
      const databases = await factory.databases();

      // Await every queued delete before releasing the lock, even if a different delete fails.
      const deletions = await Promise.allSettled(
        databases.flatMap(({ name }) =>
          name && legacyVaultDatabase.test(name) ? [deleteDatabase(factory, name)] : [],
        ),
      );

      if (deletions.some(({ status }) => status === 'rejected')) {
        return;
      }
    }

    storage.setItem(generationKey, String(localDataGeneration));
  };

  try {
    const locks = view.navigator.locks;

    if (locks) {
      await locks.request(generationKey, reset);
    } else {
      await reset();
    }
  } catch {
    // Retry on the next open. The retired names are never used by current readers or writers.
  }
}
