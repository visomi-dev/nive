import type { VaultWorkspaceKind } from '@visomi-stack/shared-db';

import { vaultLocalKey, type VaultTarget, type VaultWorkspacePage } from './vault-contracts';

export function preferWorkspace(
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

export async function selectPinPeer(pages: AsyncIterable<VaultWorkspacePage>, source: VaultTarget, household: boolean) {
  let sourceKind: VaultWorkspaceKind | undefined = household ? 'family' : undefined;
  let personal: VaultWorkspacePage['items'][number] | undefined;
  let family: VaultWorkspacePage['items'][number] | undefined;

  for await (const { items } of pages) {
    for (const item of items) {
      if (!item.deletingBackup && item.tenantId === source.tenantId && item.scopeId === source.scopeId) {
        sourceKind = item.kind;
      }

      if (preferWorkspace(item, personal, 'personal')) {
        personal = item;
      }

      if (preferWorkspace(item, family, 'family')) {
        family = item;
      }
    }
  }

  const peers = { personal: family, family: personal };
  const peer = sourceKind && peers[sourceKind];

  return peer && !peer.deletingBackup ? vaultLocalKey(peer) : undefined;
}
