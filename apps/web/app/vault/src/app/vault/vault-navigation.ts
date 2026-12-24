import { Service, inject } from '@angular/core';
import { ActivatedRoute, Router, type NavigationBehaviorOptions, type UrlTree } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { personalPath } from '@nive/web-angular/auth/session/personal-return';

import type { VaultTarget } from '../db/vault-contracts';

export const pinRecoveryCompletion = Symbol();

export type PinRecoveryCompletion = {
  [pinRecoveryCompletion]?: {
    pairingParams: VaultTarget & { sample: string; kind?: string };
    passkeyRemoved: boolean;
  };
};

export const chainedVaultUnlock = 'chained-vault-unlock';
const setupDiscovery = Symbol();

function pinResetReturnKey(target: VaultTarget): string {
  return `nive:pin-reset-return:${target.tenantId}:${target.scopeId}:${target.objectId}`;
}

export function savedPinResetReturn(view: Window | null, target: VaultTarget): string | undefined {
  try {
    return view?.sessionStorage.getItem(pinResetReturnKey(target)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function savePinResetReturn(view: Window | null, target: VaultTarget, path: string | null): void {
  try {
    const key = pinResetReturnKey(target);

    if (path) {
      view?.sessionStorage.setItem(key, path);
    } else {
      view?.sessionStorage.removeItem(key);
    }
  } catch {
    // The reset still works when tab storage is unavailable.
  }
}

export function vaultSetupReturn(value: string | null): string | null {
  const path = value?.split(/[?#]/, 1)[0];

  if (path === '/home' || path === '/household') {
    return path;
  }

  if (!path || !value || !personalPath.test(path)) {
    return null;
  }

  const { searchParams, hash } = new URL(value, 'https://internal.invalid');
  const query = new URLSearchParams();
  const setup = searchParams.get('setup');

  if (/^\/personal\/?$/.test(path) && (setup === 'choose' || setup === 'local' || setup === 'web')) {
    query.set('setup', setup);

    if (setup === 'local' && searchParams.get('entry') === 'welcome') {
      query.set('entry', 'welcome');
    }
  }

  appendBudgetPeriod(query, searchParams);

  // A setup return is carried in a query parameter. Keep only public section anchors.
  const fragment =
    /^#(?:movements|personal-(?:today|accounts|account-form|budgets|movements|movements-title|shopping|import|import-file)|today-(?:accounts|available|pending|recent)|shopping-create-title|budget-carryover-title)$/.test(
      hash,
    )
      ? hash
      : '';

  return `${path}${query.size ? `?${query}` : ''}${fragment}`;
}

function appendBudgetPeriod(query: URLSearchParams, searchParams: URLSearchParams): void {
  const day = searchParams.get('day') ?? '';
  const schedule = searchParams.get('schedule') ?? '';

  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    query.set('day', day);
  }

  if (/^(monthly|biweekly|weekly)$/.test(schedule)) {
    query.set('schedule', schedule);
  }
}

@Service({ autoProvided: false })
export class VaultNavigation {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly session = inject(Session);

  private destination: { tree: UrlTree; target: VaultTarget } | undefined;
  private viewNavigationId: number | undefined;

  async redirectToSetup(pendingSetup?: boolean): Promise<void> {
    const returnTo = vaultSetupReturn(this.router.url);

    if (
      !returnTo ||
      this.route.snapshot.data['requiresVault'] !== true ||
      (returnTo === '/home' &&
        this.router.lastSuccessfulNavigation()?.extras.state?.['returningFromVaultSetup'] === true)
    ) {
      return;
    }

    const info =
      pendingSetup === undefined
        ? undefined
        : { [setupDiscovery]: { session: this.session.cancellation(), pendingSetup } };

    await this.router.navigate(['/welcome'], {
      queryParams: returnTo === '/home' ? {} : { returnTo },
      replaceUrl: true,
      info,
    });
  }

  takeSetupDiscovery(): { target: null; pendingSetup: boolean } | undefined {
    if (this.route.snapshot.routeConfig?.path !== 'welcome') {
      return;
    }

    const info = this.router.lastSuccessfulNavigation()?.extras.info as
      { [setupDiscovery]?: { session: AbortSignal; pendingSetup: boolean } } | undefined;
    const discovery = info?.[setupDiscovery];

    if (!info || !discovery || discovery.session.aborted || discovery.session !== this.session.cancellation()) {
      return;
    }

    delete info[setupDiscovery];

    return { target: null, pendingSetup: discovery.pendingSetup };
  }

  async switchView(locked: boolean, target: VaultTarget): Promise<void> {
    const path = locked ? '/vault/unlock' : '/vault';
    const params = this.route.snapshot.queryParamMap;
    const fragment = this.route.snapshot.fragment;
    const tree = this.router.createUrlTree([path], {
      fragment: fragment === 'vault-backup' || fragment === 'vault-access-heading' ? fragment : undefined,
      queryParams: {
        ...target,
        personalSetup: params.get('personalSetup'),
        returnTo: vaultSetupReturn(params.get('returnTo')),
      },
    });
    const chained = locked && params.get('open') === 'personal';
    const replaceRecoveryId = this.router.lastSuccessfulNavigation()?.extras.state?.['replaceRecoveryId'];

    await this.navigateWithinTarget(tree, target, {
      ...(chained && { info: chainedVaultUnlock }),
      ...(typeof replaceRecoveryId === 'string' && { state: { replaceRecoveryId } }),
    });
  }

  consumeHouseholdBackup(target: VaultTarget): Promise<boolean> {
    const tree = this.router.createUrlTree([], {
      relativeTo: this.route,
      queryParams: { backup: null },
      queryParamsHandling: 'merge',
      preserveFragment: true,
    });

    return this.navigateWithinTarget(tree, target);
  }

  acceptView(target: VaultTarget | null, eligible: boolean, writerReady = false): boolean {
    const navigation = this.router.currentNavigation();
    const destination = this.destination;

    if (!eligible || !navigation || !target) {
      return false;
    }

    const incoming = navigation.extractedUrl;
    const prepared = destination?.target === target && destination.tree.toString() === incoming.toString();

    if (!prepared && !(writerReady && this.continuesPersonal())) {
      return false;
    }

    // Reuse only the already authorized target for this navigation ID.
    this.viewNavigationId = navigation.id;

    return true;
  }

  preservesTarget(id: number): boolean {
    return id === this.viewNavigationId;
  }

  continuesPersonal(): boolean {
    const navigation = this.router.currentNavigation();
    const incoming = navigation?.extractedUrl;
    const previous = navigation?.previousNavigation?.finalUrl;

    if (
      this.route.snapshot.routeConfig?.path !== 'personal' ||
      !incoming ||
      !previous ||
      !personalPath.test(incoming.toString().split(/[?#]/, 1)[0])
    ) {
      return false;
    }

    return ['tenantId', 'scopeId', 'objectId'].every(
      (key) => incoming.queryParamMap.get(key) === previous.queryParamMap.get(key),
    );
  }

  private async navigateWithinTarget(
    tree: UrlTree,
    target: VaultTarget,
    options?: NavigationBehaviorOptions,
  ): Promise<boolean> {
    const destination = { tree, target };

    this.destination = destination;

    try {
      const navigated = await this.router.navigateByUrl(tree, { ...options, replaceUrl: true });

      return navigated;
    } finally {
      if (this.destination === destination) {
        this.destination = undefined;
      }
    }
  }
}
