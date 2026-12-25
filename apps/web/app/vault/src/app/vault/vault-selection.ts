import { vaultTargetSchema, type VaultTarget } from '../db/vault-contracts';

export function vaultSelectionFragment(target: VaultTarget | null): string | undefined {
  if (target) {
    return `vault=${target.tenantId}/${target.scopeId}/${target.objectId}`;
  }

  return undefined;
}

export function vaultFragmentTarget(fragment: string | null): VaultTarget | null {
  if (!fragment?.startsWith('vault=')) {
    return null;
  }

  const parts = fragment.slice('vault='.length).split('/');

  if (parts.length !== 3) {
    return null;
  }

  const [tenantId, scopeId, objectId] = parts;
  const result = vaultTargetSchema.safeParse({ tenantId, scopeId, objectId });

  return result.success ? result.data : null;
}

export function legacyVaultSection(fragment: string | null): 'words' | 'devices' | undefined {
  if (fragment === 'vault-backup') {
    return 'words';
  }

  if (fragment === 'vault-access-heading') {
    return 'devices';
  }

  return undefined;
}
