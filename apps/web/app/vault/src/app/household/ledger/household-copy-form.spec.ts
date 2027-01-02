import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { addAccount, emptyLedger, postMovement, type Ledger } from '@nive/finance';
import { createHouseholdLedger, householdEntryLimit, householdLedgerObjectId } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { FinanceSaveNotice } from '../../finance/finance-save-notice';
import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { HouseholdDirectoryState } from '../household-directory';
import { HouseholdStore } from '../household-store';

import { householdCopyDestination } from './household-copy';
import { HouseholdCopyForm } from './household-copy-form';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const target = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID(), objectId: householdLedgerObjectId };
const accountId = crypto.randomUUID();
const date = '2026-12-14';
const movement = { kind: 'expense', accountId, amountMinor: '300', date, note: 'Synthetic groceries' } as const;

function setup(fullOnOpen: boolean, batch: boolean, readOnly = false) {
  const firstId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  const accounts = addAccount(emptyLedger(), accountId, { currency: 'MXN', name: 'Synthetic cash', openingMinor: '0' });
  const original = postMovement(postMovement(accounts, firstId, movement), secondId, movement);
  const personal = signal(original);
  const empty = createHouseholdLedger('MXN', owner);
  const expenses = Array.from({ length: householdEntryLimit }, () => ({
    id: crypto.randomUUID(),
    payerId: owner.id,
    date,
    amountMinor: '300',
    description: 'Synthetic expense',
  }));
  const contributions = expenses.map(({ id, amountMinor }) => ({ id, memberId: owner.id, date, amountMinor }));
  const full = batch ? { ...empty, contributions } : { ...empty, expenses };
  const legacy = fullOnOpen ? full : empty;
  const initial = readOnly ? { ...empty, version: 3 as const } : legacy;
  const update = vi.fn(async (transform: (ledger: Ledger) => Ledger) => personal.update(transform));
  const save = vi.fn();
  const resource = { synchronized: () => true, pending: () => false, object: () => ({ draft: false }) };
  const workspace = {
    vaultReady: () => true,
    busy: () => false,
    interactiveBusy: () => false,
    enrolled: () => false,
    privateResource: resource,
    releaseView: vi.fn(),
    detectPersonal: vi.fn(async () => undefined),
  };
  const household = { ...workspace, target: () => target, detectHousehold: vi.fn(async () => undefined) };

  TestBed.configureTestingModule({
    imports: [HouseholdCopyForm],
    providers: [provideRouter([]), FinanceSaveNotice, { provide: Session, useValue: { operationVersion: signal(0) } }],
  });

  TestBed.overrideComponent(HouseholdCopyForm, {
    set: {
      providers: [
        { provide: VaultWorkspace, useValue: workspace },
        { provide: LedgerStore, useValue: { ledger: personal, update } },
        { provide: HouseholdDirectoryState, useValue: { directory: () => ({}) } },
        {
          provide: HouseholdStore,
          useValue: {
            blocksEnabled: () => false,
            ledger: () => full,
            currentMemberId: () => owner.id,
            canSave: () => true,
            save,
          },
        },
      ],
    },
  });

  const fixture = TestBed.createComponent(HouseholdCopyForm);

  fixture.componentRef.setInput('household', household);
  fixture.componentRef.setInput('target', target);
  fixture.componentRef.setInput('initial-destination', householdCopyDestination(initial));

  if (!batch) {
    fixture.componentRef.setInput('movementId', firstId);
  }

  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === name);
  const completed = vi.fn();

  fixture.componentInstance.completed.subscribe(completed);

  return { fixture, host, button, original, personal, update, save, household, completed };
}

it.each([
  { fullOnOpen: true, batch: false, kind: 'expenses', action: 'Share this expense', skip: 'Cancel sharing' },
  {
    fullOnOpen: false,
    batch: true,
    kind: 'contributions',
    action: 'Bring expenses to household',
    skip: 'Finish without bringing expenses',
  },
])('shows the full message for $kind and keeps the copy atomic', async ({ fullOnOpen, batch, kind, action, skip }) => {
  const { fixture, host, button, original, personal, save, household, completed } = setup(fullOnOpen, batch);

  await fixture.whenStable();

  if (batch) {
    for (const checkbox of host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
      checkbox.click();
    }

    await fixture.whenStable();

    const contribution = host.querySelector<HTMLSelectElement>('select:has(option[value="contribution"])')!;

    contribution.value = 'contribution';
    contribution.dispatchEvent(new Event('change'));

    await fixture.whenStable();
  }

  button(action)!.click();

  await fixture.whenStable();

  expect(host.querySelector('[role=alert]')?.textContent).toContain(
    `You’ve reached the limit of ${householdEntryLimit} ${kind}.`,
  );

  expect(button(action)).toBeUndefined();
  expect(button('Retry opening vault')).toBeUndefined();
  expect(household.detectHousehold).toHaveBeenCalledTimes(fullOnOpen ? 0 : 1);
  expect(personal()).toEqual(original);
  expect(save).not.toHaveBeenCalled();
  expect(completed).not.toHaveBeenCalled();

  button(skip)!.click();

  expect(completed).toHaveBeenCalledOnce();
});

it('refuses a v3 copy before reserving any entries in Personal', async () => {
  const { fixture, host, button, original, personal, update, save, household } = setup(false, false, true);

  await fixture.whenStable();

  button('Share this expense')!.click();

  await fixture.whenStable();

  expect(host.querySelector('[role=alert]')?.textContent).toContain('Update Nive to save changes to your Household.');
  expect(update).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(household.detectHousehold).not.toHaveBeenCalled();
  expect(personal()).toEqual(original);
});

it('reports an interrupted Household copy before the Personal reservation is saved', async () => {
  const { fixture, button, update, save } = setup(false, false);
  const notice = TestBed.inject(FinanceSaveNotice);
  let reject!: (error: VaultError) => void;
  const pending = new Promise<void>((_, fail) => {
    reject = fail;
  });

  update.mockReturnValueOnce(pending);

  await fixture.whenStable();

  button('Share this expense')!.click();

  await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());

  fixture.destroy();
  reject(new VaultError('stale-operation'));

  await vi.waitFor(() => expect(notice.message()).toBe('Your change wasn’t saved. Try again in Household.'));

  expect(save).not.toHaveBeenCalled();
});
