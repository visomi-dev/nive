import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import {
  ActivatedRoute,
  PRIMARY_OUTLET,
  Router,
  type NavigationBehaviorOptions,
  type ParamMap,
  type UrlTree,
} from '@angular/router';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';
import { Session } from '@nive/web-angular/auth/session/session';
import {
  householdPath,
  personalPath,
  rememberWorkspaceFragment,
} from '@nive/web-angular/auth/session/workspace-return';

import type { VaultTarget } from '../db/vault-contracts';
import { householdMatcher, householdReadScreen, householdScreen } from '../household/household-route';

import { legacyVaultSection, vaultFragmentTarget } from './vault-selection';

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

  if (path === '/home') {
    return path;
  }

  if (path && householdPath.test(path)) {
    return safeReturnTo(value, '/');
  }

  if (!path || !value || !personalPath.test(path)) {
    return null;
  }

  return personalSetupReturn(value, path);
}

function personalSetupReturn(value: string, path: string): string {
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

function sameWorkspaceSelection(from: ParamMap, to: ParamMap, defaultHousehold?: VaultTarget): boolean {
  if (['tenantId', 'scopeId', 'objectId'].every((key) => from.get(key) === to.get(key))) {
    return true;
  }

  if (!defaultHousehold) {
    return false;
  }

  // The primary Household link omits the legacy selection. Reuse it only if discovery confirmed it was the default.
  return [from, to].every((params) => {
    const tenantId = params.get('tenantId');
    const scopeId = params.get('scopeId');

    if (params.has('objectId')) {
      return false;
    }

    return (
      (tenantId === null && scopeId === null) ||
      (tenantId === defaultHousehold.tenantId && scopeId === defaultHousehold.scopeId)
    );
  });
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
  private readonly document = inject(DOCUMENT);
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

    if (householdPath.test(returnTo.split('?', 1)[0])) {
      rememberWorkspaceFragment(this.document.defaultView, this.router.url);
    }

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
    const tree = this.viewDestination(locked, target);
    const params = this.route.snapshot.queryParamMap;
    const chained = locked && params.get('open') === 'personal';
    const replaceRecoveryId = this.router.lastSuccessfulNavigation()?.extras.state?.['replaceRecoveryId'];

    await this.navigateWithinTarget(tree, target, {
      ...(chained && { info: chainedVaultUnlock }),
      ...(typeof replaceRecoveryId === 'string' && { state: { replaceRecoveryId } }),
    });
  }

  consumeHouseholdBackup(target: VaultTarget): Promise<boolean> {
    const tree = this.router.createUrlTree(['/household/settings/backup'], {
      queryParams: { backup: null },
      queryParamsHandling: 'merge',
      preserveFragment: true,
    });

    return this.navigateWithinTarget(tree, target);
  }

  acceptView(
    target: VaultTarget | null,
    eligible: boolean,
    writerReady = false,
    defaultHousehold?: VaultTarget,
  ): boolean {
    const navigation = this.router.currentNavigation();
    const destination = this.destination;

    if (!eligible || !navigation || !target) {
      return false;
    }

    const incoming = navigation.extractedUrl;
    const prepared = destination?.target === target && destination.tree.toString() === incoming.toString();
    const transition = this.workspaceTransition(defaultHousehold);

    if (!prepared && (!transition?.sameTarget || !this.keepsWorkspaceView(transition, writerReady))) {
      return false;
    }

    // Reuse only the already authorized target for this navigation ID.
    this.viewNavigationId = navigation.id;

    return true;
  }

  preservesTarget(id: number): boolean {
    return id === this.viewNavigationId;
  }

  continuesWorkspace(defaultHousehold?: VaultTarget): boolean {
    return this.workspaceTransition(defaultHousehold)?.sameTarget === true;
  }

  changesWorkspaceTarget(): boolean {
    return this.workspaceTransition()?.sameTarget === false;
  }

  private viewDestination(locked: boolean, target: VaultTarget): UrlTree {
    const section = this.route.firstChild?.snapshot.data['vaultSection'] as string | undefined;
    const params = this.route.snapshot.queryParamMap;
    const fragment = this.route.snapshot.fragment;
    const legacy = locked ? undefined : legacyVaultSection(fragment);
    const destination = section ?? legacy;
    const base = destination ? `/vault/${destination}` : '/vault';
    const path = locked ? `${base}/unlock` : base;

    return this.router.createUrlTree([path], {
      fragment:
        vaultFragmentTarget(fragment) || (!legacy && legacyVaultSection(fragment))
          ? (fragment ?? undefined)
          : undefined,
      queryParams: {
        ...(!section || params.has('tenantId') ? target : {}),
        open: section ? params.get('open') : null,
        personalSetup: params.get('personalSetup'),
        returnTo: vaultSetupReturn(params.get('returnTo')),
      },
    });
  }

  private workspaceTransition(defaultHousehold?: VaultTarget) {
    const navigation = this.router.currentNavigation();
    const incoming = navigation?.extractedUrl;
    const previous = navigation?.previousNavigation?.finalUrl;
    const config = this.route.snapshot.routeConfig;

    if (!incoming || !previous || !config) {
      return;
    }

    const from = previous.toString().split(/[?#]/, 1)[0];
    const to = incoming.toString().split(/[?#]/, 1)[0];

    const personal = config.path === 'personal' && personalPath.test(from) && personalPath.test(to);
    const outlet = incoming.root.children[PRIMARY_OUTLET];
    const match =
      config.matcher === householdMatcher && householdPath.test(from) && outlet && householdMatcher(outlet.segments);

    if (!personal && !match) {
      return;
    }

    const sameTarget = sameWorkspaceSelection(previous.queryParamMap, incoming.queryParamMap, defaultHousehold);
    const screen = match
      ? householdScreen(match.posParams.screen.path, incoming.fragment, incoming.queryParamMap.has('backup'))
      : undefined;

    return { sameTarget, screen };
  }

  private keepsWorkspaceView({ screen }: { screen?: string }, writerReady: boolean): boolean {
    if (screen === undefined) {
      return writerReady;
    }

    // Copy can select a different Household scope.
    return householdReadScreen(screen) || (writerReady && screen !== 'expenses/copy');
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
