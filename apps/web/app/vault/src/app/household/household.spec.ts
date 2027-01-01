import { Session } from '@nive/web-angular/auth/session/session';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { createHouseholdLedger, householdLedgerObjectId } from '@nive/household';
import { VaultError } from '@visomi-stack/shared-db';

import type { VaultObject } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceNotice } from '../shared/vault/vault-messages';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';

import { HouseholdDirectoryState } from './household-directory';
import { HouseholdChecklist } from './purchases/household-checklist';
import { HouseholdStore } from './household-store';
import { Household } from './household';

const yes = () => true;
const no = () => false;

it.each(['first open', 'later pull'])('shows the Household view after a corrupt %s', async (when) => {
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const ledger = { ...createHouseholdLedger('MXN', owner, 'Synthetic shared household'), version: 3 as const };
  const target = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID(), objectId: householdLedgerObjectId };
  const object = signal<VaultObject | null>(null);
  const unreadable = signal(false);
  const notice = signal('');
  const lock = vi.fn();
  const workspace = {
    target: () => target,
    awaitingHouseholdVerification: no,
    busy: no,
    canInitialize: no,
    canWriteObject: no,
    enrolled: yes,
    hasBinding: yes,
    vaultReady: yes,
    retainedHouseholdChecklist: no,
    keepChecklistForNavigation: vi.fn(),
    pendingHouseholdUpload: no,
    notice,
    lock,
    checkSpaceUsage: vi.fn(),
    privateResource: {
      object,
      householdBlocksEnabled: () => false,
      householdUnreadable: unreadable,
      pending: no,
      conflict: no,
      pinRetirement: () => null,
      recovery: { passphrase: () => null },
      membership: () => ({ registry: { phase: 'ready' } }),
    },
  };

  const session = new AbortController();

  TestBed.configureTestingModule({
    imports: [Household],
    providers: [
      provideRouter([]),
      { provide: Session, useValue: { cancellation: () => session.signal, operationVersion: () => 0 } },
    ],
  });

  TestBed.overrideComponent(Household, {
    set: {
      providers: [
        HouseholdStore,
        HouseholdChecklist,
        { provide: HouseholdDirectoryState, useValue: { directory: () => null, canManage: no } },
        { provide: VaultWorkspace, useValue: workspace },
        { provide: VaultSyncStatus, useValue: { networkOnline: yes } },
      ],
    },
  });

  const view = TestBed.createComponent(Household);
  const host = view.nativeElement as HTMLElement;

  if (when === 'later pull') {
    object.set({ text: JSON.stringify(ledger), household: ledger, revision: 1 });

    await view.whenStable();

    notice.set(vaultWorkspaceNotice(new VaultError('corrupt'), true, false));

    await view.whenStable();

    expect(host.textContent).toContain('Synthetic shared household');
    expect(host.textContent).toContain('We couldn’t verify the encrypted data.');

    return;
  }

  unreadable.set(true);

  await view.whenStable();

  expect(host.querySelector('[role=alert]')?.textContent).toContain('We couldn’t read the household transactions.');
  expect(host.querySelector('app-loading-skeleton, app-loading-status')).toBeNull();
  expect(host.querySelector('a[href*="/household/settings/backup"]')?.textContent).toContain('Household backup');

  const lockButton = [...host.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Lock household vault'),
  );

  lockButton!.click();

  expect(lock).toHaveBeenCalledOnce();
});
