import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';

import { VaultWorkspace } from '../../db/vault-workspace';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { VaultNavigation } from '../../vault/vault-navigation';
import { HouseholdDirectoryState } from '../household-directory';

import { HouseholdRecovery } from './household-recovery';

it('only shows the retirement disclosure when another member has an older backup', async () => {
  const records = signal([
    { payload: { change: { kind: 'approve', memberKind: 'recovery', proof: { deviceId: 'newer' } } } },
  ]);
  const membership = () => ({
    registry: {
      devices: ['older', 'newer'].map((id) => ({ id, ownerId: 'member', approvedAt: '2026-12-01T12:00:00Z' })),
    },
    verified: { records: records() },
  });

  TestBed.configureTestingModule({
    imports: [HouseholdRecovery],
    providers: [
      provideRouter([]),
      { provide: VaultWorkspace, useValue: { busy: () => false, target: () => null, privateResource: { membership } } },
      { provide: HouseholdDirectoryState, useValue: { canManage: () => true } },
      { provide: Session, useValue: { user: () => ({ id: 'owner' }) } },
      { provide: VaultNavigation, useValue: {} },
      { provide: VaultWorkspaces, useValue: {} },
      { provide: SurfaceLinks, useValue: {} },
    ],
  });

  const view = TestBed.createComponent(HouseholdRecovery);
  const host = view.nativeElement as HTMLElement;

  await view.whenStable();

  expect(host.querySelector('app-more-options')).toBeNull();

  records.update((value) => [
    { payload: { change: { kind: 'approve', memberKind: 'recovery', proof: { deviceId: 'older' } } } },
    ...value,
  ]);

  await view.whenStable();

  const disclosure = host.querySelector<HTMLButtonElement>('app-more-options button[app-action-row]')!;

  expect(disclosure.textContent).toContain('Remove a member’s old backup');
  expect(host.querySelector('#household-old-backup')).toBeNull();
  disclosure.click();

  await view.whenStable();

  expect(host.querySelector('#household-old-backup')).not.toBeNull();
});
