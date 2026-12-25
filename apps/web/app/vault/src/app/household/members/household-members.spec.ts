import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { HouseholdDirectory } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { VaultWorkspace } from '../../db/vault-workspace';
import { ClientDatabase } from '../../shared/db/database';
import { VaultSession } from '../../shared/vault/vault-session';
import { DatabaseHttp } from '../../shared/db/http';
import { VaultNavigation } from '../../vault/vault-navigation';
import { HouseholdApi } from '../household-api';
import { HouseholdStore } from '../household-store';
import { HouseholdDirectoryState } from '../household-directory';

import { HouseholdMembers } from './household-members';

const ownerId = '11111111-1111-4111-8111-111111111111';
const memberId = '22222222-2222-4222-8222-222222222222';

function render(role: HouseholdDirectory['role'], section = 'people') {
  const directory = signal<HouseholdDirectory>({
    role,
    self: role === 'owner' ? ownerId : memberId,
    members: [
      { id: ownerId, label: null, role: 'owner' },
      { id: memberId, label: 'Synthetic member', role: 'member' },
    ],
    invites: [],
  });
  const api = vi.fn();
  const refresh = vi.fn();
  const changeMembership = vi.fn();
  const workspaceBusy = signal(false);
  const head = { members: new Map(), rotating: false };

  TestBed.configureTestingModule({
    imports: [HouseholdMembers],
    providers: [
      provideRouter([]),
      HouseholdApi,
      VaultNavigation,
      { provide: HouseholdStore, useValue: { ledger: () => null } },
      { provide: Session, useValue: { user: () => ({ id: ownerId }) } },
      { provide: DatabaseHttp, useValue: { vault: api } },
      { provide: ClientDatabase, useValue: {} },
      { provide: AuthHttp, useValue: {} },
      { provide: VaultSession, useValue: {} },
      { provide: VaultProfile, useValue: {} },
      { provide: VaultWorkspaces, useValue: {} },
      {
        provide: VaultWorkspace,
        useValue: {
          vaultReady: () => true,
          target: () => ({ tenantId: ownerId, scopeId: memberId }),
          busy: workspaceBusy,
          interactiveBusy: () => false,
          unlockMethod: () => 'passkey-prf',
          privateResource: { membership: () => ({ registry: { phase: 'ready', devices: [] }, verified: { head } }) },
          changeMembership,
        },
      },
      {
        provide: HouseholdDirectoryState,
        useValue: { directory, failure: () => false, canManage: () => directory().role !== 'member', refresh },
      },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdMembers);

  fixture.componentRef.setInput('ownerLabel', 'Synthetic owner');
  fixture.componentRef.setInput('ledgerReady', true);
  fixture.componentRef.setInput('section', section);
  fixture.detectChanges();

  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === name);

  return { fixture, api, refresh, changeMembership, workspaceBusy, host, button };
}

it('shows only display labels and omits member administration for ordinary members', () => {
  const { host, button } = render('member');

  const [owner, member] = host.querySelectorAll('li');

  expect(owner.textContent).toContain('Synthetic owner');
  expect(owner.textContent).toContain('Owner');
  expect(member.textContent).toContain('Synthetic member');
  expect(member.textContent).toContain('Member');
  expect(host.textContent).not.toContain(memberId);
  expect(button('Create invitation')).toBeUndefined();
  expect(button('Remove member')).toBeUndefined();
  expect(button('Appoint co-admin')).toBeUndefined();
});

it('discloses retained copies before removal and passes the scoped server decision to rotation', async () => {
  const { fixture, api, changeMembership, workspaceBusy, host, button } = render('owner');

  api.mockResolvedValue({ ids: [memberId], checkpoint: 'synthetic-checkpoint' });
  workspaceBusy.set(true);
  fixture.detectChanges();
  button('Remove member')?.click();
  fixture.detectChanges();

  await fixture.whenStable();

  expect(host.textContent).toContain('They may still have copies of data or keys they already received.');
  expect(host.querySelector('#household-remove-heading')).toBe(fixture.nativeElement.ownerDocument.activeElement);
  expect(button('Remove member and rotate key')?.disabled).toBe(true);
  expect(api).not.toHaveBeenCalled();
  expect(changeMembership).not.toHaveBeenCalled();

  workspaceBusy.set(false);
  fixture.detectChanges();

  button('Remove member and rotate key')?.click();

  await fixture.whenStable();

  expect(changeMembership).toHaveBeenCalledWith(
    { ids: [memberId], checkpoint: 'synthetic-checkpoint', householdMemberId: memberId },
    expect.any(String),
  );
});

it('explains the history limit when the server refuses a new invitation', async () => {
  const { fixture, api, host } = render('co-admin', 'invitations');

  api.mockRejectedValue(new HttpErrorResponse({ status: 409, error: { error: 'household_history_limit' } }));

  host.querySelector<HTMLInputElement>('input[name=label]')!.value = 'Synthetic label';
  host
    .querySelector('form:has(input[name="label"])')
    ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  await fixture.whenStable();

  fixture.detectChanges();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'This household has rotated its keys too many times to add members or devices for now.',
  );
});
