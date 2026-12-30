import { DOCUMENT } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { Service, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import {
  exampleVaultWorkspacePageSchema,
  VaultError,
  type VaultPasskeyUse,
  type VaultWorkspaceKind,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { replicaId } from '@visomi-stack/web-frontend-db';
import { householdLedgerObjectId } from '@nive/household';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';

import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { VaultSession } from '../shared/vault/vault-session';
import { retryVaultRequest } from '../shared/db/vault-retry';
import { vaultSetupReturn } from '../vault/vault-navigation';
import { vaultStorageKey } from '../shared/storage/local-data';

import { recoveryDeferralStatus } from './deferred-recovery';
import { checkMembership } from './example-membership';
import { readRecoveryWords, verifyRecoveryIdentity } from './example-vault-recovery';
import {
  vaultLocalKey,
  personalLedgerObjectId,
  vaultPrivatePath,
  rosterSchema,
  scopeSchema,
  type VaultTarget,
  type VaultWorkspacePage,
} from './vault-contracts';

// Directory providers are recreated on navigation, but the account session is shared.
const sessionWorkspaceKinds = new WeakMap<
  AbortSignal,
  { ownerId: string; version: number; kinds: Map<string, VaultWorkspaceKind> }
>();

function workspaceKey({ tenantId, scopeId }: Pick<VaultTarget, 'tenantId' | 'scopeId'>): string {
  return `${tenantId}/${scopeId}`;
}

function preferWorkspace(
  item: VaultWorkspacePage['items'][number],
  current: VaultWorkspacePage['items'][number] | undefined,
  kind: VaultWorkspaceKind,
  selected?: Pick<VaultTarget, 'tenantId' | 'scopeId'>,
): boolean {
  if (item.kind !== kind || (kind === 'personal' && !item.owner)) {
    return false;
  }

  if (selected) {
    return item.tenantId === selected.tenantId && item.scopeId === selected.scopeId;
  }

  if (!current) {
    return true;
  }

  return item.owner === current.owner ? item.createdAt < current.createdAt : item.owner;
}

function revokedDeviceKey(binding: WrappingContext): string {
  return vaultStorageKey(`nive:revoked-personal-device:${binding.ownerId}`);
}

export function hasOwnerRecoveryCopy(registry: ReturnType<typeof rosterSchema.parse>, ownerId: string): boolean {
  return registry.devices.some(
    (device) =>
      device.ownerId === ownerId && device.recoveryCopyAvailable && !device.revokedAt && !device.removalRequested,
  );
}

export function rememberRevokedDevice(view: Window | null, binding: WrappingContext): void {
  try {
    view?.localStorage.setItem(revokedDeviceKey(binding), binding.deviceId);
  } catch {
    // Browsers that deny storage also deny offline eligibility.
  }
}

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

  private readonly result = signal<ReturnType<typeof exampleVaultWorkspacePageSchema.parse> | null>(null);

  readonly deleting = signal<VaultWorkspacePage['items'][number] | null>(null);
  readonly loadFailure = signal<{ after?: string } | null>(null);

  readonly page = this.result.asReadonly();

  canResumePersonal(): boolean {
    const bindings = this.vault.knownBindings();
    const ownerId = localVaultOwner(this.session);

    if (!bindings.length || !ownerId) {
      return false;
    }

    const target = this.rememberedWorkspace(vaultStorageKey(`nive:personal-workspace:${ownerId}`));

    return Boolean(
      target &&
      bindings.some((binding) => {
        const scope = binding.key.scope;

        return (
          scope.kind === 'resource' &&
          scope.tenantId === target.tenantId &&
          scope.resourceId === target.scopeId &&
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

  async deleteWorkspace(item: Pick<VaultTarget, 'tenantId' | 'scopeId'>, abortSignal: AbortSignal) {
    const kinds = this.workspaceKinds();

    await this.api.vault(
      `/workspaces/${item.tenantId}/${item.scopeId}`,
      { confirmScopeId: item.scopeId },
      abortSignal,
      'DELETE',
    );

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
      this.result.set({ ...page, items: [...(after ? (this.page()?.items ?? []) : []), ...page.items] });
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
      const workspace = this.rememberedWorkspace(cacheKey);

      return workspace ? { ...workspace, objectId: personalLedgerObjectId } : null;
    }

    return this.discoverPersonal(abortSignal).then(
      ({ target }) => target,
      (error: unknown) => {
        abortSignal.throwIfAborted();

        if (error instanceof HttpErrorResponse && error.status === 0) {
          const retained = this.rememberedWorkspace(cacheKey);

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

    const { workspace, pendingSetup, hasHousehold } = await this.findWorkspace('personal', abortSignal);

    abortSignal.throwIfAborted();
    this.rememberWorkspace(vaultStorageKey(`nive:personal-workspace:${ownerId}`), workspace);

    const target = workspace && { ...workspace, objectId: personalLedgerObjectId };

    return { target, pendingSetup, hasHousehold };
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
      const directory = await this.findWorkspace('family', abortSignal, selected);

      workspace = directory.workspace;
      hasPersonal = directory.hasPersonal;
      isDefault = directory.isDefault;
    }

    if (selected && !workspace) {
      throw Object.assign(new Error('scope_access_denied'), { code: 'scope_access_denied' });
    }

    return { target: workspace ? { ...workspace, objectId: householdLedgerObjectId } : null, hasPersonal, isDefault };
  }

  async localAgentEnrolled(target: VaultTarget, abortSignal: AbortSignal): Promise<boolean> {
    const ownerId = this.session.user()?.id;
    const raw = await this.api.vault(`${vaultPrivatePath(target)}/devices`, undefined, abortSignal);
    const { devices } = rosterSchema.parse(raw);

    return devices.some(
      ({ localAgent, ownerId: owner, revokedAt, removalRequested }) =>
        localAgent && owner === ownerId && !revokedAt && !removalRequested,
    );
  }

  async forgetLocal(target: Pick<VaultTarget, 'tenantId' | 'scopeId'>, abortSignal: AbortSignal) {
    const binding = await this.vault.localLatestBinding(vaultLocalKey(target));

    if (!binding) {
      return;
    }

    this.vault.lockContext(binding);

    const storage = await this.database.vault(binding.ownerId, abortSignal);

    try {
      await storage.deleteWorkspace(binding);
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

    await this.router.navigate(['/vault'], {
      queryParams: { ...target, objectId: target.scopeId, ...this.returnParams() },
    });
  }

  async startSetup(abortSignal: AbortSignal, additional = false, kind?: VaultWorkspaceKind) {
    const body = { ...(additional ? { additional: true } : {}), ...(kind ? { kind } : {}) };
    const raw = await this.api.vault('/workspaces/setup', body, abortSignal);

    return scopeSchema.nullable().parse(raw);
  }

  async verifiedEnrollment(binding: WrappingContext | undefined, abortSignal: AbortSignal) {
    if (binding && !this.session.full() && this.revokedDevice(binding)) {
      return undefined;
    }

    // This browser may unlock offline after verified setup or pairing has pinned the server's control state.
    const local = await (binding && this.previouslyEnrolled(binding, abortSignal));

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

  async recoveryTargets(abortSignal: AbortSignal): Promise<{ target: VaultTarget; use: VaultPasskeyUse }[]> {
    const households: { target: VaultTarget; use: VaultPasskeyUse }[] = [];
    let personal: VaultWorkspacePage['items'][number] | undefined;

    for await (const { items } of this.workspacePages(abortSignal)) {
      for (const item of items) {
        if (item.deletingBackup) {
          continue;
        }

        const { tenantId, scopeId } = item;

        if (item.kind === 'family') {
          households.push({ target: { tenantId, scopeId, objectId: householdLedgerObjectId }, use: 'household' });
        } else if (item.kind === 'personal' && preferWorkspace(item, personal, 'personal')) {
          personal = item;
        }
      }
    }

    if (personal) {
      households.unshift({
        target: { tenantId: personal.tenantId, scopeId: personal.scopeId, objectId: personalLedgerObjectId },
        use: 'personal',
      });
    }

    return households;
  }

  private async findWorkspace(
    kind: VaultWorkspaceKind,
    abortSignal: AbortSignal,
    selected?: Pick<VaultTarget, 'tenantId' | 'scopeId'>,
  ) {
    let primary: VaultWorkspacePage['items'][number] | undefined;
    let explicit: VaultWorkspacePage['items'][number] | undefined;
    const discovery = { pendingSetup: false, hasPersonal: false, hasHousehold: false };

    for await (const page of this.workspacePages(abortSignal)) {
      discovery.pendingSetup ||= page.pendingSetup === true;

      for (const item of page.items) {
        discovery.hasPersonal ||= preferWorkspace(item, undefined, 'personal');
        discovery.hasHousehold ||= item.kind === 'family' && !item.deletingBackup;

        if (preferWorkspace(item, primary, kind)) {
          primary = item;
        }

        if (selected && preferWorkspace(item, undefined, kind, selected)) {
          explicit = item;
        }
      }
    }

    const workspace = selected ? explicit : primary;

    if (workspace?.deletingBackup) {
      throw new VaultError('unavailable');
    }

    return {
      workspace: workspace ? { tenantId: workspace.tenantId, scopeId: workspace.scopeId } : null,
      isDefault: Boolean(workspace && workspace === primary),
      ...discovery,
    };
  }

  private async *workspacePages(abortSignal: AbortSignal) {
    let after: string | null = null;

    do {
      const page: Awaited<ReturnType<VaultWorkspaces['readWorkspacePage']>> = await retryVaultRequest(
        () => this.readWorkspacePage(abortSignal, after),
        abortSignal,
        this.api.waitForLimit,
      );

      yield page;
      after = page.next;
    } while (after);
  }

  private async readWorkspacePage(abortSignal: AbortSignal, after?: string | null) {
    const kinds = this.workspaceKinds();
    const query = new URLSearchParams({ includeDeleting: 'true' });

    if (after) {
      query.set('after', after);
    }

    const raw = await this.api.vault(`/workspaces?${query}`, undefined, abortSignal);
    const page = exampleVaultWorkspacePageSchema.parse(raw);

    abortSignal.throwIfAborted();

    if (kinds && kinds === this.workspaceKinds()) {
      for (const item of page.items) {
        if (item.deletingBackup) {
          kinds.delete(workspaceKey(item));
        } else {
          kinds.set(workspaceKey(item), item.kind);
        }
      }
    }

    return page;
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

  private rememberWorkspace(cacheKey: string, workspace: ReturnType<typeof scopeSchema.parse> | null): void {
    try {
      this.document.defaultView?.localStorage.setItem(cacheKey, JSON.stringify(workspace));
    } catch {
      // The verified online directory remains usable when browser storage is blocked.
    }
  }

  private rememberedWorkspace(cacheKey: string) {
    try {
      const cached = this.document.defaultView?.localStorage.getItem(cacheKey);

      return cached ? scopeSchema.parse(JSON.parse(cached) as unknown) : null;
    } catch {
      return null;
    }
  }

  private returnParams() {
    const params = this.route.snapshot.queryParamMap;

    return { personalSetup: params.get('personalSetup'), returnTo: vaultSetupReturn(params.get('returnTo')) };
  }

  private revokedDevice(binding: WrappingContext): boolean {
    try {
      return this.document.defaultView?.localStorage.getItem(revokedDeviceKey(binding)) === binding.deviceId;
    } catch {
      return true;
    }
  }

  private async previouslyEnrolled(binding: WrappingContext, abortSignal: AbortSignal) {
    const storage = await this.database.replica(binding.ownerId, abortSignal);

    try {
      const verified = await storage.hasVerifiedControl(replicaId(binding.ownerId, binding.key, binding.key.scope));

      return verified;
    } finally {
      storage.close();
    }
  }
}
