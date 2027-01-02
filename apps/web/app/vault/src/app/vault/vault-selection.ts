import { vaultAddressSchema, type VaultAddress } from '../db/vault-contracts';

export function vaultSelectionFragment(target: VaultAddress | null): string | undefined {
  if (target) {
    return `vault=${target.tenantId}/${target.scopeId}/${target.objectId}`;
  }

  return undefined;
}

export function vaultFragmentTarget(fragment: string | null): VaultAddress | null {
  if (!fragment?.startsWith('vault=')) {
    return null;
  }

  const parts = fragment.slice('vault='.length).split('/');

  if (parts.length !== 3) {
    return null;
  }

  const [tenantId, scopeId, objectId] = parts;
  const result = vaultAddressSchema.safeParse({ tenantId, scopeId, objectId });

  return result.success ? result.data : null;
}
