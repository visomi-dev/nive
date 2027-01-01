import { HttpErrorResponse } from '@angular/common/http';
import { localVaultOwner, type Session } from '@nive/web-angular/auth/session/session';
import {
  authoritativeVaultDenial,
  hasVaultProductProtocol,
  legacyVaultProduct,
  niveVaultProduct,
  rosterSchema,
  VaultError,
  vaultWireProductSchema,
  type VaultProduct,
  type VaultWorkspaceTarget,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { replicaId } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import type { ClientDatabase } from '../shared/db/database';
import type { DatabaseHttp } from '../shared/db/http';
import { vaultStorageKey } from '../shared/storage/local-data';

import { savedWorkspaceSchema, vaultPrivatePath, type VaultAddress, type VaultTarget } from './vault-contracts';

type Sources = {
  database: ClientDatabase;
  session: Session;
  api: DatabaseHttp;
  view: Window | null;
};

export function workspaceKey({ tenantId, scopeId }: Pick<VaultWorkspaceTarget, 'tenantId' | 'scopeId'>): string {
  return `${tenantId}/${scopeId}`;
}

export async function resolveWorkspaceProduct(
  sources: Sources,
  address: VaultAddress,
  signal: AbortSignal,
): Promise<VaultTarget> {
  const local = await localWorkspaceProducts(sources, signal);
  const retained = local.get(workspaceKey(address));

  if (retained) {
    return { ...address, product: retained };
  }

  if (!sources.session.full() || sources.view?.navigator.onLine === false) {
    throw new VaultError('unavailable');
  }

  const raw = await sources.api
    .vault(`/workspaces/${address.tenantId}/${address.scopeId}/product`, undefined, signal)
    .catch((error: unknown) => {
      if (error instanceof HttpErrorResponse && error.status === 404 && !hasVaultProductProtocol(error.headers)) {
        return {};
      }

      throw error;
    });
  const { product } = z.strictObject({ product: vaultWireProductSchema }).parse(raw);

  return { ...address, product };
}

export async function isRetainedWorkspace(
  sources: Sources,
  { tenantId, scopeId }: Pick<VaultWorkspaceTarget, 'tenantId' | 'scopeId'>,
  abortSignal: AbortSignal,
): Promise<boolean> {
  const local = await localWorkspaceProducts(sources, abortSignal);

  if (!local.has(workspaceKey({ tenantId, scopeId }))) {
    return false;
  }

  return sources.api.vault(`/workspaces/${tenantId}/${scopeId}/product`, undefined, abortSignal).then(
    () => false,
    (error: unknown) => {
      abortSignal.throwIfAborted();

      return (
        error instanceof HttpErrorResponse && error.status === 425 && error.error?.error === 'vault_migration_retained'
      );
    },
  );
}

export async function localWorkspaceProducts(
  sources: Sources,
  signal: AbortSignal,
): Promise<Map<string, VaultProduct>> {
  const products = new Map<string, VaultProduct>();
  const owner = localVaultOwner(sources.session, false);

  if (!owner) {
    return products;
  }

  const remembered = readRememberedWorkspace(sources.view, vaultStorageKey(`nive:personal-workspace:${owner}`));

  if (remembered) {
    products.set(workspaceKey(remembered), remembered.product);
  }

  const storage = await sources.database.vault(owner, signal);

  try {
    const bindings = await storage.latestBindings(owner);

    for (const { key } of bindings) {
      if (key.domain === 'private-resources' && key.scope.kind === 'resource') {
        const target = { tenantId: key.scope.tenantId, scopeId: key.scope.resourceId, product: key.product };

        checkWorkspaceProduct(products, target);
        products.set(workspaceKey(target), target.product);
      }
    }

    return products;
  } finally {
    storage.close();
  }
}

export function checkWorkspaceProduct(products: Map<string, VaultProduct>, target: VaultWorkspaceTarget): void {
  const retained = products.get(workspaceKey(target));

  if (retained && retained !== target.product) {
    throw new VaultError('unsupported-version');
  }
}

export async function requireAvailableVaultProducts(
  products: ReadonlyMap<string, VaultProduct>,
  directory: AsyncIterable<{ items: readonly VaultWorkspaceTarget[]; productAware: boolean }>,
): Promise<void> {
  const retained = new Set([...products].filter(([, product]) => product === niveVaultProduct).map(([key]) => key));

  if (!retained.size) {
    return;
  }

  let productAware = true;

  for await (const page of directory) {
    productAware &&= page.productAware;

    const { items } = page;

    for (const item of items) {
      retained.delete(workspaceKey(item));
    }

    if (!retained.size) {
      return;
    }
  }

  if (!productAware) {
    throw new VaultError('unsupported-version');
  }
}

export function rollbackVaultDenial(error: unknown, product: VaultProduct): boolean {
  return (
    error instanceof HttpErrorResponse &&
    (error.status === 403 || error.status === 404 || error.error?.error === 'key_scope_uninitialized') &&
    !authoritativeVaultDenial(product, hasVaultProductProtocol(error.headers))
  );
}

export function rethrowVaultDenial(error: unknown, product: VaultProduct): never {
  throw rollbackVaultDenial(error, product) ? new VaultError('unsupported-version') : error;
}

export async function readLocalAgentEnrollment(sources: Sources, target: VaultTarget, signal: AbortSignal) {
  const ownerId = sources.session.user()?.id;
  const raw = await sources.api.vault(`${vaultPrivatePath(target)}/devices`, undefined, signal);
  const { devices, key } = rosterSchema.parse(raw);

  if (key.product !== target.product) {
    throw new VaultError('unsupported-version');
  }

  return devices.some(
    ({ localAgent, ownerId: owner, revokedAt, removalRequested }) =>
      localAgent && owner === ownerId && !revokedAt && !removalRequested,
  );
}

export function readRememberedWorkspace(view: Window | null, cacheKey: string) {
  try {
    const cached = view?.localStorage.getItem(cacheKey);

    return cached ? savedWorkspaceSchema.parse(JSON.parse(cached) as unknown) : null;
  } catch {
    return null;
  }
}

function revokedDeviceKey(binding: WrappingContext): string {
  const { tenantId, resourceId } =
    binding.key.scope.kind === 'resource' ? binding.key.scope : { tenantId: '', resourceId: '' };

  return vaultStorageKey(`nive:revoked-personal-device:${binding.ownerId}:${tenantId}:${resourceId}`);
}

export function rememberRevokedDevice(view: Window | null, binding: WrappingContext): void {
  try {
    const storage = view?.localStorage;

    if (binding.key.product === legacyVaultProduct) {
      storage?.setItem(vaultStorageKey(`nive:revoked-personal-device:${binding.ownerId}`), binding.deviceId);
    }

    storage?.setItem(revokedDeviceKey(binding), binding.deviceId);
  } catch {
    // Browsers that deny storage also deny offline eligibility.
  }
}

export function rememberWorkspace(view: Window | null, cacheKey: string, workspace: VaultWorkspaceTarget | null): void {
  try {
    const saved =
      workspace?.product === legacyVaultProduct
        ? { tenantId: workspace.tenantId, scopeId: workspace.scopeId }
        : workspace;

    view?.localStorage.setItem(cacheKey, JSON.stringify(saved));
  } catch {
    // The verified online directory remains usable when browser storage is blocked.
  }
}

export function isRevokedDevice(view: Window | null, binding: WrappingContext): boolean {
  try {
    const storage = view?.localStorage;
    const legacy = vaultStorageKey(`nive:revoked-personal-device:${binding.ownerId}`);

    return [revokedDeviceKey(binding), legacy].some((key) => storage?.getItem(key) === binding.deviceId);
  } catch {
    return true;
  }
}

export async function hasVerifiedLocalEnrollment(
  database: ClientDatabase,
  binding: WrappingContext,
  signal: AbortSignal,
) {
  const storage = await database.replica(binding.ownerId, signal);

  try {
    const verified = await storage.hasVerifiedControl(replicaId(binding.ownerId, binding.key, binding.key.scope));

    return verified;
  } finally {
    storage.close();
  }
}
