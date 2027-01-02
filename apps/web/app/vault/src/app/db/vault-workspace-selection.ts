import { VaultError, type VaultWorkspaceKind } from '@visomi-stack/shared-db';

import { vaultLocalKey, type VaultTarget, type VaultWorkspacePage } from './vault-contracts';

type Workspace = VaultWorkspacePage['items'][number];
type Selection = Pick<VaultTarget, 'tenantId' | 'scopeId'>;

export async function findDirectoryWorkspace(
  pages: AsyncIterable<VaultWorkspacePage & { productAware: boolean }>,
  kind: VaultWorkspaceKind,
  selected?: Selection,
  usePrimaryIfCurrent = false,
) {
  let primary: Workspace | undefined;
  let explicit: Workspace | undefined;
  const discovery = { pendingSetup: false, hasPersonal: false, hasHousehold: false, productAware: true };

  for await (const page of pages) {
    discovery.pendingSetup ||= page.pendingSetup === true;
    discovery.productAware &&= page.productAware;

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

  const allowDefault = !selected || (usePrimaryIfCurrent && discovery.productAware);

  return {
    ...directorySelection(primary, explicit, allowDefault),
    ...discovery,
  };
}

function directorySelection(primary: Workspace | undefined, explicit: Workspace | undefined, allowDefault: boolean) {
  const item = explicit ?? (allowDefault ? primary : undefined);

  if (item?.deletingBackup) {
    throw new VaultError('unavailable');
  }

  return {
    workspace: item ? { tenantId: item.tenantId, scopeId: item.scopeId, product: item.product } : null,
    isDefault: item !== undefined && item === primary,
  };
}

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
