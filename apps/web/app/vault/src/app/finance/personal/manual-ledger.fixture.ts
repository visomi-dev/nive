import { signal, type Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { addAccount, emptyLedger, postMovement, type Ledger } from '@nive/finance';
import { vi } from 'vitest';

import { VaultWorkspace } from '../../db/vault-workspace';

import type { Accounts } from './accounts/accounts';
import { PersonalActivityState } from './activity/personal-activity-state';
import { LedgerChanges } from './ledger-changes';
import { LedgerStore } from './ledger-store';
import type { Movements } from './movements/movements';

export const accountId = 'e4d07e45-d196-428f-8c84-d250994923ba';
export const movementId = 'c81ca8a4-75ac-43b2-ab80-a3b37179fdf9';
export const savingsId = '445d4b18-6a6b-49fb-af5f-cf6159c3ce25';

const ready = () => true;
const guardReady = () => ready;
const stopWatching = () => undefined;

export function setup(component: typeof Accounts | typeof Movements, date: string, providers: Provider[] = []) {
  const initial = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic account',
    currency: 'MXN',
    openingMinor: '10000',
  });
  const ledger = signal(
    postMovement(
      addAccount(initial, savingsId, { name: 'Synthetic savings', currency: 'MXN', openingMinor: '0' }),
      movementId,
      {
        kind: 'expense',
        date,
        accountId,
        amountMinor: '1200',
        note: 'Synthetic note',
      },
    ),
  );
  const revision = signal(1);
  const pending = signal(false);
  const canWriteObject = signal(true);
  const conflict = signal(false);
  const write = async (
    transform: (before: Ledger) => Ledger,
    _authorized?: () => boolean,
    _revision?: number,
    beforeWrite?: () => void,
  ) => {
    beforeWrite?.();
    ledger.set(transform(ledger()));
    revision.update((value) => value + 1);
  };
  const update = vi.fn(write);
  const navigate = vi.fn<Router['navigate']>().mockResolvedValue(true);
  const queueWrite = () => {
    update.mockImplementationOnce(async (transform) => {
      pending.set(true);

      await write(transform);
    });
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      LedgerChanges,
      {
        provide: PersonalActivityState,
        useValue: { history: () => null, loading: () => false, failed: () => false, watch: () => stopWatching },
      },
      { provide: LedgerStore, useValue: { ledger, revision, update, guardReady } },
      { provide: VaultWorkspace, useValue: { canWriteObject, privateResource: { pending, conflict } } },
      ...providers,
    ],
  });

  vi.spyOn(TestBed.inject(Router), 'navigate').mockImplementation(navigate);

  const fixture = TestBed.createComponent<Accounts | Movements>(component);
  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string, scope: ParentNode = host) =>
    [...scope.querySelectorAll('button')].find((element) => element.textContent?.trim() === name)!;
  const fill = (id: string, value: string) => {
    const control = host.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)!;

    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const submit = (id: string) =>
    host
      .querySelector(`#${id}`)!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const dialog = () => host.querySelector<HTMLDialogElement>('dialog[open]');

  fixture.detectChanges();

  const modal = host.querySelector<HTMLDialogElement>('app-ledger-confirmation dialog')!;

  modal.showModal = () => modal.setAttribute('open', '');
  modal.close = () => {
    modal.removeAttribute('open');
    modal.dispatchEvent(new Event('close'));
  };

  const value = (id: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)?.value;

  return {
    fixture,
    host,
    button,
    fill,
    submit,
    dialog,
    ledger,
    navigate,
    revision,
    update,
    pending,
    canWriteObject,
    queueWrite,
    value,
  };
}
