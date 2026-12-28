import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import type { HouseholdDirectory } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { VaultWorkspace } from '../../db/vault-workspace';
import { HouseholdRemovalUnconfirmed } from '../../db/vault-membership-removal';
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

async function render(role: HouseholdDirectory['role'], section = 'people') {
  const roster = signal<HouseholdDirectory | null>(null);
  const failure = signal(false);
  const directory: HouseholdDirectory = {
    role,
    self: role === 'owner' ? ownerId : memberId,
    members: [
      { id: ownerId, role: 'owner' },
      { id: memberId, role: 'member' },
    ],
    invites: [],
  };

  roster.set(directory);
  const api = vi.fn();
  const refresh = vi.fn();
  const changeMembership = vi.fn<VaultWorkspace['changeMembership']>().mockResolvedValue(true);
  const workspaceBusy = signal(false);
  const head = { members: new Map(), rotating: false };
  const session = new AbortController();
  const vault = new AbortController();

  TestBed.configureTestingModule({
    imports: [HouseholdMembers],
    providers: [
      provideRouter([{ path: 'away', children: [] }]),
      HouseholdApi,
      VaultNavigation,
      {
        provide: HouseholdStore,
        useValue: {
          ledger: () => ({ members: [{ id: memberId, name: 'Synthetic member' }] }),
          blocksEnabled: () => false,
          saveInviteLabel: vi.fn(),
        },
      },
      { provide: Session, useValue: { user: () => ({ id: ownerId }), cancellation: () => session.signal } },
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
          vault: { cancellation: () => vault.signal },
          privateResource: { membership: () => ({ registry: { phase: 'ready', devices: [] }, verified: { head } }) },
          changeMembership,
        },
      },
      {
        provide: HouseholdDirectoryState,
        useValue: { directory: roster, failure, canManage: () => roster()?.role !== 'member', refresh },
      },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdMembers);

  fixture.componentRef.setInput('ownerLabel', 'Synthetic owner');
  fixture.componentRef.setInput('ledgerReady', true);
  fixture.componentRef.setInput('section', section);

  await fixture.whenStable();

  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === name);

  return {
    fixture,
    api,
    refresh,
    changeMembership,
    workspaceBusy,
    host,
    button,
    session,
    vault,
    roster,
    directory,
    failure,
  };
}

it('shows only display labels and omits member administration for ordinary members', async () => {
  const { host, button } = await render('member');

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
  const { fixture, api, changeMembership, workspaceBusy, refresh, host, button } = await render('owner');

  api.mockResolvedValue({ ids: [memberId], checkpoint: 'synthetic-checkpoint' });
  workspaceBusy.set(true);

  await fixture.whenStable();

  button('Remove member')!.click();

  await fixture.whenStable();

  expect(host.textContent).toContain('They may keep copies of what they already received.');
  const heading = host.querySelector('#household-remove-heading');

  expect(heading).toBe(fixture.nativeElement.ownerDocument.activeElement);
  expect(heading?.closest('li')?.textContent).toContain('Synthetic member');
  expect(heading?.closest('li')?.textContent).not.toContain('Appoint co-admin');
  expect(button('Remove from Household')?.disabled).toBe(true);
  expect(api).not.toHaveBeenCalled();
  expect(changeMembership).not.toHaveBeenCalled();

  workspaceBusy.set(false);

  await fixture.whenStable();

  button('Remove from Household')!.click();

  await fixture.whenStable();

  expect(changeMembership).toHaveBeenCalledWith(
    {
      ids: [memberId],
      checkpoint: 'synthetic-checkpoint',
      householdMemberId: memberId,
      retrySignal: expect.any(AbortSignal),
    },
    expect.any(String),
    expect.any(Function),
    expect.any(Function),
  );

  expect(refresh).toHaveBeenCalledOnce();
  expect(host.querySelector('#household-remove-heading')).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('keeps a rejected removal open and fetches a new decision on the next click', async () => {
  const { fixture, api, changeMembership, refresh, host, button } = await render('owner');

  api
    .mockResolvedValueOnce({ ids: [memberId], checkpoint: 'first-checkpoint' })
    .mockResolvedValueOnce({ ids: [memberId], checkpoint: 'current-checkpoint' });

  changeMembership.mockImplementationOnce(async (_decision, _success, _start, onFailure) => {
    onFailure!(new HttpErrorResponse({ status: 409, error: { error: 'device_state_conflict' } }));

    return false;
  });

  button('Remove member')!.click();

  await fixture.whenStable();

  button('Remove from Household')!.click();

  await fixture.whenStable();

  expect(host.querySelector('#household-remove-heading')?.textContent).toContain('Synthetic member');
  expect(host.querySelector('ul')?.textContent).toContain('Synthetic member');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('We couldn’t remove this member. Try again.');
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(api).toHaveBeenCalledOnce();
  expect(changeMembership).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();

  button('Remove from Household')!.click();

  await fixture.whenStable();

  expect(api.mock.calls.map(([path]) => path)).toEqual([
    expect.stringContaining(`/members/${memberId}/removal`),
    expect.stringContaining(`/members/${memberId}/removal`),
  ]);

  expect(changeMembership.mock.calls.map(([decision]) => decision)).toEqual([
    {
      ids: [memberId],
      checkpoint: 'first-checkpoint',
      householdMemberId: memberId,
      retrySignal: expect.any(AbortSignal),
    },
    {
      ids: [memberId],
      checkpoint: 'current-checkpoint',
      householdMemberId: memberId,
      retrySignal: expect.any(AbortSignal),
    },
  ]);

  expect(refresh).toHaveBeenCalledOnce();
  expect(host.querySelector('#household-remove-heading')).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('shows the retry message and keeps the review open when the workspace cannot start', async () => {
  const { fixture, api, changeMembership, refresh, host, button } = await render('owner');

  api.mockResolvedValue({ ids: [memberId], checkpoint: 'synthetic-checkpoint' });
  changeMembership.mockResolvedValueOnce(false);

  button('Remove member')!.click();

  await fixture.whenStable();

  button('Remove from Household')!.click();

  await fixture.whenStable();

  expect(host.querySelector('#household-remove-heading')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('We couldn’t remove this member. Try again.');
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it('asks the user to check the list when the removal outcome is unknown', async () => {
  const { fixture, api, changeMembership, refresh, host, button } = await render('owner');

  api.mockResolvedValue({ ids: [memberId], checkpoint: 'synthetic-checkpoint' });
  changeMembership.mockImplementationOnce(async (_decision, _success, _start, onFailure) => {
    onFailure!(new HouseholdRemovalUnconfirmed(new HttpErrorResponse({ status: 0 })));

    return false;
  });

  button('Remove member')!.click();

  await fixture.whenStable();

  button('Remove from Household')!.click();

  await fixture.whenStable();

  expect(host.querySelector('#household-remove-heading')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'We couldn’t confirm the change. Reload the page and check the member list.',
  );

  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it.each(['leave', 'lock', 'sign out'])('stays silent on a pending removal failure after %s', async (action) => {
  const { fixture, api, changeMembership, refresh, host, button, session, vault } = await render('owner');
  let finish!: () => void;
  const result = new Promise<boolean>((resolve) => {
    finish = () => resolve(false);
  });

  api.mockResolvedValue({ ids: [memberId], checkpoint: 'synthetic-checkpoint' });
  changeMembership.mockReturnValueOnce(result);

  button('Remove member')!.click();

  await fixture.whenStable();

  button('Remove from Household')!.click();

  await fixture.whenStable();

  expect(changeMembership).toHaveBeenCalledOnce();

  if (action === 'leave') {
    await TestBed.inject(Router).navigateByUrl('/away');
  } else if (action === 'lock') {
    vault.abort();
  } else {
    session.abort();
  }

  expect(changeMembership.mock.calls[0][0]).toMatchObject({ retrySignal: { aborted: true } });

  finish();

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it('explains the history limit when the server refuses a new invitation', async () => {
  const { fixture, api, host } = await render('co-admin', 'invitations');

  api.mockRejectedValue(new HttpErrorResponse({ status: 409, error: { error: 'household_history_limit' } }));

  host.querySelector<HTMLInputElement>('input[name=label]')!.value = 'Synthetic label';
  host
    .querySelector('form:has(input[name="label"])')
    ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'This household has rotated its keys too many times to add members or devices for now.',
  );
});

it.each(['short', 'long', 'failure'] as const)('handles a %s roster request', async (outcome) => {
  const { fixture, host, roster, directory, failure, button, refresh } = await render('owner');

  document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    roster.set(null);
    fixture.detectChanges();

    expect(host.querySelector('h1')?.textContent?.trim()).toBe('Household members');
    expect(host.querySelector('app-loading-skeleton [aria-busy="true"]')).toBeTruthy();
    expect(host.querySelector('[data-loading-skeleton]')).toBeNull();
    vi.advanceTimersByTime(outcome === 'long' ? 2199 : 100);
    fixture.detectChanges();
    expect(host.querySelector('[data-loading-skeleton]')).toBeNull();

    if (outcome === 'long') {
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(host.querySelector('[data-loading-skeleton] [role="status"]')?.textContent).toContain('Loading…');
    }

    if (outcome === 'failure') {
      failure.set(true);
      fixture.detectChanges();
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('couldn’t be loaded');
      button('Try again')?.click();
      expect(refresh).toHaveBeenCalledOnce();
    } else {
      roster.set(directory);
      fixture.detectChanges();
      expect(host.textContent).toContain('Synthetic member');
    }

    expect(host.querySelector('app-loading-skeleton')).toBeNull();
  } finally {
    vi.useRealTimers();
    document.documentElement.style.removeProperty('--ui-loading-delay-ms');
  }
});

it.each(['unavailable', 'rejected', 'cancelled'] as const)(
  'keeps copying available when sharing is %s',
  async (outcome) => {
    const { fixture, api, host, button } = await render('owner', 'invitations');
    const share = vi
      .fn()
      .mockRejectedValue(new DOMException('', outcome === 'cancelled' ? 'AbortError' : 'NotAllowedError'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    const navigator = host.ownerDocument.defaultView!.navigator;

    const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share');
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: outcome === 'unavailable' ? undefined : share,
    });

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    try {
      api.mockResolvedValue({ id: memberId, secret: 'A'.repeat(43) });
      host.querySelector<HTMLInputElement>('input[name=label]')!.value = 'Synthetic invitee';
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

      await fixture.whenStable();

      const shareButton = button('Share link');

      expect(share).not.toHaveBeenCalled();

      if (outcome === 'unavailable') {
        expect(shareButton).toBeUndefined();
      } else {
        shareButton!.click();

        await fixture.whenStable();

        expect(share).toHaveBeenCalledOnce();
      }

      expect(button('Share link') !== undefined).toBe(outcome === 'cancelled');
      expect(host.querySelector('[role=alert]') !== null).toBe(outcome === 'rejected');
      button('Copy link')!.click();

      await fixture.whenStable();

      expect(writeText).toHaveBeenCalledWith(host.querySelector<HTMLInputElement>('#household-invite-link')?.value);
      expect(host.querySelector('[role=status]')?.textContent).toContain('Invitation link copied.');
    } finally {
      if (originalShare) {
        Object.defineProperty(navigator, 'share', originalShare);
      } else {
        Reflect.deleteProperty(navigator, 'share');
      }

      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  },
);
