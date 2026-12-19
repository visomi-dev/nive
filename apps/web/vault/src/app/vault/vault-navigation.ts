import { Service, inject } from '@angular/core';
import { ActivatedRoute, Router, type UrlTree } from '@angular/router';

import type { VaultTarget } from '../db/vault-contracts';

export const chainedVaultUnlock = 'chained-vault-unlock';

@Service({ autoProvided: false })
export class VaultNavigation {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  private destination: { tree: UrlTree; target: VaultTarget } | undefined;
  private viewNavigationId: number | undefined;

  async switchView(locked: boolean, target: VaultTarget): Promise<void> {
    const path = locked ? '/vault/unlock' : '/vault';
    const tree = this.router.createUrlTree([path], {
      queryParams: { ...target, personalSetup: this.route.snapshot.queryParamMap.get('personalSetup') },
    });
    const destination = { tree, target };

    this.destination = destination;

    try {
      const chained = locked && this.route.snapshot.queryParamMap.get('open') === 'personal';

      await this.router.navigateByUrl(tree, { replaceUrl: true, ...(chained && { info: chainedVaultUnlock }) });
    } finally {
      if (this.destination === destination) {
        this.destination = undefined;
      }
    }
  }

  acceptView(target: VaultTarget | null, eligible: boolean): boolean {
    const navigation = this.router.currentNavigation();
    const destination = this.destination;

    if (
      !eligible ||
      !navigation ||
      destination?.target !== target ||
      destination.tree.toString() !== navigation.extractedUrl.toString()
    ) {
      return false;
    }

    // A prepared navigation may reuse only the already authorized target for this navigation ID.
    this.viewNavigationId = navigation.id;

    return true;
  }

  preservesTarget(id: number): boolean {
    return id === this.viewNavigationId;
  }
}
