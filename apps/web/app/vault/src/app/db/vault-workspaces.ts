import { DOCUMENT } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { Service, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import {
  niveVaultProduct,
  vaultWorkspacePageSchema,
  vaultWorkspaceResponseSchema,
  VaultError,
  type VaultPasskeyUse,
  type VaultWorkspaceKind,
  type VaultWorkspaceTarget,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { householdLedgerObjectId } from '@nive/household';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';

import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { VaultSession } from '../shared/vault/vault-session';
import { retryVaultRequest } from '../shared/db/vault-retry';
import { vaultSetupReturn } from '../vault/vault-navigation';
import { vaultStorageKey } from '../shared/storage/local-data';

import { removeUnlinkedReviewCopies } from './kept-change-storage';
import { recoveryDeferralStatus } from './deferred-recovery';
import { findDirectoryWorkspace, preferWorkspace, selectPinPeer } from './vault-workspace-selection';
import {
  checkWorkspaceProduct,
  hasVerifiedLocalEnrollment,
  isRetainedWorkspace,
  isRevokedDevice,
  rememberWorkspace,
  localWorkspaceProducts,
  readRememberedWorkspace,
  readLocalAgentEnrollment,
  requireAvailableVaultProducts,
  resolveWorkspaceProduct,
  rollbackVaultDenial,
  workspaceKey,
} from './vault-workspace-product';
import { checkMembership } from './example-membership';
import { hasOwnerRecoveryCopy, readRecoveryWords, verifyRecoveryIdentity } from './example-vault-recovery';
import {
  vaultLocalKey,
  personalLedgerObjectId,
  vaultPrivatePath,
  rosterSchema,
  type VaultAddress,
  type VaultTarget,
  type VaultWorkspacePage,
} from './vault-contracts';

// Directory providers are recreated on navigation, but the account session is shared.
const sessionWorkspaceKinds = new WeakMap<
  AbortSignal,
  { ownerId: string; version: number; kinds: Map<string, VaultWorkspaceKind> }
>();

export { hasOwnerRecoveryCopy } from './example-vault-recovery';

/** Directory of authorized vault workspaces. */
@Service({ autoProvided: false })
export class VaultWorkspaces {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly api = inject(DatabaseHttp);
  private readonly database = inject(ClientDatabase);
  private readonly vault = inject(VaultSession);

  private readonly result = signal<VaultWorkspacePage | null>(null);

  private readonly productSources = {
    database: this.database,
    session: this.session,
    api: this.api,
    view: this.document.defaultView,
  };

  readonly deleting = signal<VaultWorkspacePage['items'][number] | null>(null);
  readonly loadFailure = signal<{ after?: string } | null>(null);

  readonly page = this.result.asReadonly();

  canResumePersonal(): boolean {
    const bindings = this.vault.knownBindings();
    const ownerId = localVaultOwner(this.session);

    if (!bindings.length || !ownerId) {
      return false;
    }

    const target = readRememberedWorkspace(
      this.document.defaultView,
      vaultStorageKey(`nive:personal-workspace:${ownerId}`),
    );

    return Boolean(
      target &&
      bindings.some((binding) => {
        const scope = binding.key.scope;

        return (
          scope.kind === 'resource' &&
          scope.tenantId === target.tenantId &&
          scope.resourceId === target.scopeId &&
          binding.key.product === target.product &&
          this.vault.canResume(binding)
        );
      }),
    );
  }

  async deleteSelected(abortSignal: AbortSignal) {
    const item = this.deleting();

    if (!item?.owner) {
      return;
    }

    await this.deleteWorkspace(item, abortSignal);
  }

  async deleteWorkspace(item: VaultWorkspaceTarget, abortSignal: AbortSignal) {
    const kinds = this.workspaceKinds();
    const owner = localVaultOwner(this.session);

    await this.api.vault(
      `/workspaces/${item.tenantId}/${item.scopeId}`,
      { confirmScopeId: item.scopeId },
      abortSignal,
      'DELETE',
    );

    this.database.discardWorkspace?.(owner, item.tenantId, item.scopeId);

    kinds?.delete(workspaceKey(item));
    abortSignal.throwIfAborted();

    // Reflect the committed deletion while local cleanup and the directory refresh finish.
    this.result.update(
      (page) =>
        page && {
          ...page,
          items: page.items.filter(({ tenantId, scopeId }) => tenantId !== item.tenantId || scopeId !== item.scopeId),
        },
    );

    this.deleting.set(null);

    await this.forgetLocal(item, abortSignal);

    await this.load(abortSignal);
  }

  reset(): void {
    this.result.set(null);
    this.loadFailure.set(null);
  }

  async load(abortSignal: AbortSignal, after?: string): Promise<void> {
    try {
      const page = await this.readWorkspacePage(abortSignal, after);

      abortSignal.throwIfAborted();
      this.loadFailure.set(null);
      const { productAware: _productAware, ...directory } = page;

      this.result.set({ ...directory, items: [...(after ? (this.page()?.items ?? []) : []), ...page.items] });
    } catch {
      abortSignal.throwIfAborted();
      this.loadFailure.set({ after });
    }
  }

  async personalTarget(abortSignal: AbortSignal, localOnly = false): Promise<VaultTarget | null> {
    const ownerId = localVaultOwner(this.session);

    if (!ownerId) {
      throw new VaultError('unavailable');
    }

    const cacheKey = vaultStorageKey(`nive:personal-workspace:${ownerId}`);

    if (localOnly) {
      abortSignal.throwIfAborted();
      const workspace = readRememberedWorkspace(this.document.defaultView, cacheKey);

      return workspace ? { ...workspace, objectId: personalLedgerObjectId } : null;
    }

    return this.discoverPersonal(abortSignal).then(
      ({ target }) => target,
      (error: unknown) => {
        abortSignal.throwIfAborted();

        if (error instanceof HttpErrorResponse && error.status === 0) {
          const retained = readRememberedWorkspace(this.document.defaultView, cacheKey);

          if (retained) {
            return { ...retained, objectId: personalLedgerObjectId };
          }
        }

        throw error;
      },
    );
  }

  async discoverPersonal(abortSignal: AbortSignal) {
    const ownerId = localVaultOwner(this.session);

    if (!ownerId) {
      throw new VaultError('unavailable');
    }

    const cache = vaultStorageKey(`nive:personal-workspace:${ownerId}`);
    const retained = readRememberedWorkspace(this.document.defaultView, cache);
    const selected = retained?.product === niveVaultProduct ? retained : undefined;
    const { workspace, pendingSetup, hasHousehold, productAware } = await findDirectoryWorkspace(
      this.workspacePages(abortSignal),
      'personal',
      selected,
      true,
    ).catch((error: unknown) => {
      throw selected && rollbackVaultDenial(error, selected.product) ? new VaultError('unsupported-version') : error;
    });

    if (selected && !workspace && !productAware) {
      throw new VaultError('unsupported-version');
    }

    abortSignal.throwIfAborted();
    rememberWorkspace(this.document.defaultView, cache, workspace);

    const target = workspace && { ...workspace, objectId: personalLedgerObjectId };

    return { target, pendingSetup, hasHousehold };
  }

  resolveTarget(address: VaultAddress, abortSignal: AbortSignal): Promise<VaultTarget> {
    return resolveWorkspaceProduct(this.productSources, address, abortSignal);
  }

  async verifyTargetProducts(targets: readonly VaultWorkspaceTarget[], abortSignal: AbortSignal): Promise<void> {
    const local = await localWorkspaceProducts(this.productSources, abortSignal);

    for (const target of targets) {
      checkWorkspaceProduct(local, target);
    }
  }

  async householdTarget(
    abortSignal: AbortSignal,
    setup = false,
    selected?: Pick<VaultTarget, 'tenantId' | 'scopeId'>,
  ): Promise<{ target: VaultTarget | null; hasPersonal: boolean; isDefault: boolean }> {
    const reservation = await (setup ? this.startSetup(abortSignal, false, 'family') : null);
    let workspace = reservation;
    let hasPersonal = false;
    let isDefault = false;

    if (!workspace) {
      const directory = await findDirectoryWorkspace(this.workspacePages(abortSignal), 'family', selected);

      if (selected && !directory.workspace) {
        if (directory.productAware) {
          this.database.discardWorkspace?.(localVaultOwner(this.session), selected.tenantId, selected.scopeId);
        } else {
          await this.guardMissingHousehold(selected, abortSignal);
        }
      }

      workspace = directory.workspace;
      hasPersonal = directory.hasPersonal;
      isDefault = directory.isDefault;
    }

    if (selected && !workspace) {
      const retained = await isRetainedWorkspace(this.productSources, selected, abortSignal);

      if (retained) {
        return this.householdTarget(abortSignal);
      }

      throw Object.assign(new Error('scope_access_denied'), { code: 'scope_access_denied' });
    }

    return { target: workspace ? { ...workspace, objectId: householdLedgerObjectId } : null, hasPersonal, isDefault };
  }

  localAgentEnrolled(target: VaultTarget, abortSignal: AbortSignal): Promise<boolean> {
    return readLocalAgentEnrollment(this.productSources, target, abortSignal);
  }

  async forgetLocal(target: VaultWorkspaceTarget, abortSignal: AbortSignal) {
    const binding = await this.vault.localLatestBinding(vaultLocalKey(target));

    if (!binding) {
      return;
    }

    this.vault.lockContext(binding);

    const storage = await this.database.vault(binding.ownerId, abortSignal);

    try {
      await storage.deleteWorkspace(binding);

      await removeUnlinkedReviewCopies(this.database, binding, abortSignal).catch(() => undefined);
    } finally {
      storage.close();
    }
  }

  async createWorkspace(abortSignal: AbortSignal, current: () => void) {
    const target = await this.startSetup(
      abortSignal,
      Boolean(this.page()?.items.some(({ kind }) => kind !== 'family')),
    );

    current();

    if (!target) {
      await this.load(abortSignal);

      return;
    }

    const { tenantId, scopeId } = target;

    await this.router.navigate(['/vault'], {
      queryParams: { tenantId, scopeId, objectId: scopeId, ...this.returnParams() },
    });
  }

  async startSetup(abortSignal: AbortSignal, additional = false, kind?: VaultWorkspaceKind) {
    const local = await localWorkspaceProducts(this.productSources, abortSignal);

    await requireAvailableVaultProducts(local, this.workspacePages(abortSignal));

    const body = { ...(additional ? { additional: true } : {}), ...(kind ? { kind } : {}) };
    const raw = await this.api.vault('/workspaces/setup', body, abortSignal);
    const target = vaultWorkspaceResponseSchema.nullable().parse(raw);

    if (target) {
      checkWorkspaceProduct(local, target);
    }

    return target;
  }

  async verifiedEnrollment(binding: WrappingContext | undefined, abortSignal: AbortSignal) {
    if (binding && !this.session.full() && isRevokedDevice(this.document.defaultView, binding)) {
      return undefined;
    }

    // This browser may unlock offline after verified setup or pairing has pinned the server's control state.
    const local = await (binding && hasVerifiedLocalEnrollment(this.database, binding, abortSignal));

    if (binding && local) {
      return { phase: 'enrolled', binding, recoveryWordsAvailable: undefined } as const;
    }

    return undefined;
  }

  async enrollment(
    target: VaultTarget,
    binding: WrappingContext | undefined,
    abortSignal: AbortSignal,
    pauseUnlock = false,
  ) {
    const verified = await this.verifiedEnrollment(binding, abortSignal);

    if (verified) {
      return verified;
    }

    try {
      const path = `${vaultPrivatePath(target)}/devices`;
      const raw = await (pauseUnlock
        ? this.api.vault(path, undefined, abortSignal, 'GET', { pauseUnlock })
        : this.api.vault(path, undefined, abortSignal));
      const registry = rosterSchema.parse(raw);

      if (registry.key.product !== target.product) {
        throw new VaultError('unsupported-version');
      }

      if (!registry.objectBackup) {
        throw new VaultError('unavailable');
      }

      const enrolledHere = registry.devices.some(
        ({ id, ownerId, revokedAt }) => id === binding?.deviceId && ownerId === binding.ownerId && !revokedAt,
      );

      const ownerId = localVaultOwner(this.session);

      return {
        phase: 'enrolled',
        binding: enrolledHere ? binding : undefined,
        recoveryWordsAvailable: ownerId ? hasOwnerRecoveryCopy(registry, ownerId) : undefined,
      } as const;
    } catch (error) {
      if (error instanceof HttpErrorResponse && error.error?.error === 'key_scope_uninitialized') {
        return { phase: 'empty', binding } as const;
      }

      throw error;
    }
  }

  async openWorkspace({ tenantId, scopeId, kind }: VaultWorkspacePage['items'][number], current: () => void) {
    current();

    if (kind === 'family') {
      await this.router.navigate(['/household'], { queryParams: { tenantId, scopeId } });

      return;
    }

    await this.router.navigate(['/vault'], {
      queryParams: { tenantId, scopeId, objectId: scopeId, ...this.returnParams() },
    });
  }

  async personalRecovery(abortSignal: AbortSignal) {
    const ownerId = localVaultOwner(this.session);
    const target = await this.personalTarget(abortSignal);

    if (!ownerId || !target) {
      return { mode: 'new' as const };
    }

    const path = vaultPrivatePath(target);
    const raw = await this.api.vault(`${path}/devices`, undefined, abortSignal);
    const registry = rosterSchema.parse(raw);

    if (hasOwnerRecoveryCopy(registry, ownerId)) {
      await this.verifyRecoveryAccount(abortSignal);

      return { mode: 'personal' as const, target };
    }

    const status = await this.api.vault(`${path}/recovery-deferral`, undefined, abortSignal).catch((error: unknown) => {
      if (error instanceof HttpErrorResponse && error.status === 404) {
        return null;
      }

      throw error;
    });
    const pending = status && recoveryDeferralStatus.parse(status).approvedAt;

    return { mode: pending ? ('pending' as const) : ('new' as const) };
  }

  async verifyRecoveryAccount(abortSignal: AbortSignal): Promise<void> {
    await this.api.vault('/recovery-authentication', undefined, abortSignal);
  }

  async verifyPersonalRecovery(target: VaultTarget, words: string, abortSignal: AbortSignal) {
    const ownerId = localVaultOwner(this.session);
    const origin = this.document.defaultView?.location.origin;

    if (!ownerId || !origin) {
      throw new VaultError('unavailable');
    }

    const key = vaultLocalKey(target);
    const path = vaultPrivatePath(target);
    const authority = await readRecoveryWords(this.api, path, { key, origin, ownerId }, words, abortSignal);
    const raw = await this.api.vault(`${path}/devices`, undefined, abortSignal);
    const registry = rosterSchema.parse(raw);
    const storage = await this.database.replica(ownerId, abortSignal);

    try {
      const membership = await checkMembership(registry, ownerId, storage, key, { anchor: authority.pin });

      await verifyRecoveryIdentity(membership, authority);

      abortSignal.throwIfAborted();
    } finally {
      storage.close();
    }
  }

  async passkeyUse(target: Pick<VaultTarget, 'tenantId' | 'scopeId'>, abortSignal: AbortSignal) {
    abortSignal.throwIfAborted();

    const key = workspaceKey(target);
    let kind = this.workspaceKinds()?.get(key);

    if (!kind) {
      for await (const { items } of this.workspacePages(abortSignal)) {
        const workspace = items.find((item) => workspaceKey(item) === key);

        if (workspace && !workspace.deletingBackup) {
          kind = workspace.kind;
          break;
        }
      }
    }

    return kind === 'family' ? 'household' : kind;
  }

  pinPeerKey(target: VaultTarget, household: boolean, abortSignal: AbortSignal) {
    return selectPinPeer(this.workspacePages(abortSignal, true), target, household);
  }

  async recoveryTargets(abortSignal: AbortSignal): Promise<{ target: VaultTarget; use: VaultPasskeyUse }[]> {
    const households: { target: VaultTarget; use: VaultPasskeyUse }[] = [];
    let personal: VaultWorkspacePage['items'][number] | undefined;

    for await (const { items } of this.workspacePages(abortSignal)) {
      for (const item of items) {
        if (item.deletingBackup) {
          continue;
        }

        const { tenantId, scopeId, product } = item;

        if (item.kind === 'family') {
          households.push({
            target: { tenantId, scopeId, product, objectId: householdLedgerObjectId },
            use: 'household',
          });
        } else if (item.kind === 'personal' && preferWorkspace(item, personal, 'personal')) {
          personal = item;
        }
      }
    }

    if (personal) {
      households.unshift({
        target: {
          tenantId: personal.tenantId,
          scopeId: personal.scopeId,
          product: personal.product,
          objectId: personalLedgerObjectId,
        },
        use: 'personal',
      });
    }

    return households;
  }

  private async guardMissingHousehold(target: Pick<VaultTarget, 'tenantId' | 'scopeId'>, abortSignal: AbortSignal) {
    const retained = await localWorkspaceProducts(this.productSources, abortSignal);

    if (retained.get(workspaceKey(target)) === niveVaultProduct) {
      throw new VaultError('unsupported-version');
    }
  }

  private async *workspacePages(abortSignal: AbortSignal, openVault = false) {
    let after: string | null = null;

    do {
      const page: Awaited<ReturnType<VaultWorkspaces['readWorkspacePage']>> = await retryVaultRequest(
        () => this.readWorkspacePage(abortSignal, after, openVault),
        abortSignal,
        this.api.waitForLimit,
      );

      yield page;
      after = page.next;
    } while (after);
  }

  private async readWorkspacePage(abortSignal: AbortSignal, after?: string | null, openVault = false) {
    const kinds = this.workspaceKinds();
    const query = new URLSearchParams({ includeDeleting: 'true' });

    if (after) {
      query.set('after', after);
    }

    let productAware = false;
    const onResponse = (current: boolean) => (productAware = current);
    const raw = await (openVault
      ? this.api.readOpenVaultDirectory(query, abortSignal, onResponse)
      : this.api.vault(`/workspaces?${query}`, undefined, abortSignal, 'GET', { onResponse }));
    const page = vaultWorkspacePageSchema.parse(raw);
    const local = await localWorkspaceProducts(this.productSources, abortSignal);

    abortSignal.throwIfAborted();

    for (const item of page.items) {
      checkWorkspaceProduct(local, item);
    }

    if (kinds && kinds === this.workspaceKinds()) {
      for (const item of page.items) {
        if (item.deletingBackup) {
          kinds.delete(workspaceKey(item));
        } else {
          kinds.set(workspaceKey(item), item.kind);
        }
      }
    }

    return { ...page, productAware };
  }

  private workspaceKinds() {
    const cancellation = this.session.cancellation();
    const ownerId = localVaultOwner(this.session, false);

    if (cancellation.aborted || !ownerId) {
      sessionWorkspaceKinds.delete(cancellation);

      return;
    }

    const version = this.session.operationVersion();
    const current = sessionWorkspaceKinds.get(cancellation);

    if (current?.ownerId === ownerId && current.version === version) {
      return current.kinds;
    }

    const kinds = new Map<string, VaultWorkspaceKind>();

    if (!current) {
      cancellation.addEventListener('abort', () => sessionWorkspaceKinds.delete(cancellation), { once: true });
    }

    sessionWorkspaceKinds.set(cancellation, { ownerId, version, kinds });

    return kinds;
  }

  private returnParams() {
    const params = this.route.snapshot.queryParamMap;

    return { personalSetup: params.get('personalSetup'), returnTo: vaultSetupReturn(params.get('returnTo')) };
  }
}
