import { DOCUMENT } from '@angular/common';
import { Injector, Service, inject } from '@angular/core';

import { savedWorkspaceSchema, vaultLocalKey } from '../db/vault-contracts';
import { vaultStorageKey } from '../shared/storage/local-data';

/** Reads the local Personal binding metadata without opening the vault or using its keys. */
@Service()
export class PushDevice {
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  async binding(ownerId: string) {
    try {
      const storage = this.document.defaultView?.localStorage;
      const saved = storage?.getItem(vaultStorageKey(`nive:personal-workspace:${ownerId}`));

      if (saved) {
        const { VaultSession } = await import('../shared/vault/vault-session');
        const target = savedWorkspaceSchema.parse(JSON.parse(saved) as unknown);
        const binding = await this.injector.get(VaultSession).localLatestBinding(vaultLocalKey(target));

        if (binding?.ownerId === ownerId) {
          return { vaultDeviceId: binding.deviceId, vaultProduct: target.product };
        }
      }
    } catch {
      // A browser session can use notifications before a Personal vault is available.
    }

    return undefined;
  }
}
