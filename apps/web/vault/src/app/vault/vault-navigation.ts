import { Service, inject } from '@angular/core';
import { ActivatedRoute, Router, type UrlTree } from '@angular/router';

import type { VaultTarget } from '../db/vault-contracts';

export const chainedVaultUnlock = 'chained-vault-unlock';

export function vaultSetupReturn(value: string | null): string | null {
  const path = value?.split(/[?#]/, 1)[0];

  if (path === '/home' || path === '/household') {
    return path;
  }

  if (path !== '/personal' || !value) {
    return null;
  }

  const { searchParams, hash } = new URL(value, 'https://internal.invalid');
  const query = new URLSearchParams();
  const setup = searchParams.get('setup');

  if (setup === 'choose' || setup === 'local' || setup === 'web') {
    query.set('setup', setup);

    if (setup === 'local' && searchParams.get('entry') === 'welcome') {
      query.set('entry', 'welcome');
    }
  }

  const fragment = /^#[\w-]{1,100}$/.test(hash) ? hash : '';

  return `${path}${query.size ? `?${query}` : ''}${fragment}`;
}

@Service({ autoProvided: false })
export class VaultNavigation {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  private destination: { tree: UrlTree; target: VaultTarget } | undefined;
  private viewNavigationId: number | undefined;

  async redirectToSetup(): Promise<void> {
    const returnTo = vaultSetupReturn(this.router.url);

    if (this.route.snapshot.data['requiresVault'] === true && returnTo) {
      await this.router.navigate(['/welcome'], {
        queryParams: returnTo === '/home' ? {} : { returnTo },
        replaceUrl: true,
      });
    }
  }

  async switchView(locked: boolean, target: VaultTarget): Promise<void> {
    const path = locked ? '/vault/unlock' : '/vault';
    const params = this.route.snapshot.queryParamMap;
    const tree = this.router.createUrlTree([path], {
      queryParams: {
        ...target,
        personalSetup: params.get('personalSetup'),
        returnTo: vaultSetupReturn(params.get('returnTo')),
      },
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
