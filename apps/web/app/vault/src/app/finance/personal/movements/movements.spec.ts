import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { addAccount, emptyLedger, postMovement, type FinanceOperation, type Ledger } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { PersonalActivityState } from '../activity/personal-activity-state';
import { LedgerChanges } from '../ledger-changes';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { localDate } from '../ledger-view';
import { accountId, setup as setupManualLedger } from '../manual-ledger.fixture';
import { topicMatcher } from '../personal-route';
import { FinanceSaveNotice } from '../../finance-save-notice';

import { Movements } from './movements';

const listPath = '/personal/movements';
const idFor = (index: number) => `cefb4ea7-4fa1-4c69-bacf-${String(index).padStart(12, '0')}`;
const stopDiscovering = () => undefined;

function syntheticMovement(index: number): Ledger['movements'][number] {
  return {
    id: idFor(index),
    category: index === 0 ? 'Old category' : 'Current category',
    movement: {
      kind: 'expense',
      accountId,
      amountMinor: '123',
      date: index === 0 ? '2026-05-01' : '2026-06-01',
      note: `Synthetic movement ${index}`,
    },
  };
}

async function setup(url = listPath) {
  const ledger = signal({
    ...addAccount(emptyLedger(), accountId, { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' }),
    movements: Array.from({ length: 120 }, (_, index) => syntheticMovement(index)),
  });
  const save = (operation: FinanceOperation) => {
    if (operation.kind !== 'add_transaction' || !operation.movementId) {
      return Promise.resolve(false);
    }

    const { movementId, movement, category } = operation;

    ledger.update((current) => postMovement(current, movementId, movement, category));

    return Promise.resolve(true);
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        {
          path: 'personal',
          children: [{ matcher: topicMatcher('movements', ['detail', 'add/expense']), component: Movements }],
        },
      ]),
      { provide: LedgerStore, useValue: { ledger } },
      { provide: LedgerDay, useValue: { today: signal('2026-06-02') } },
      { provide: LedgerChanges, useValue: { busy: signal(false), save } },
      { provide: VaultWorkspace, useValue: { canWriteObject: () => true, privateResource: { conflict: () => false } } },
      {
        provide: PersonalActivityState,
        useValue: { visible: () => false, canRead: () => false, discover: () => stopDiscovering },
      },
    ],
  });

  const harness = await RouterTestingHarness.create(url);
  const host = harness.routeNativeElement!;
  const rows = () => [
    ...host.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Movement list"] [data-movement-row] > a'),
  ];
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === label)!;
  const select = async (filter: string, value: string) => {
    const control = host.querySelector<HTMLSelectElement>(`#personal-filter-${filter}`)!;

    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));

    await harness.fixture.whenStable();
  };

  await harness.fixture.whenStable();

  return { ledger, rows, button, select, harness };
}

it('names each date group with a year only for dates outside the current year', async () => {
  const { harness, ledger } = await setup();
  const entry = syntheticMovement(120);

  ledger.update((current) => ({
    ...current,
    movements: [syntheticMovement(119), { ...entry, movement: { ...entry.movement, date: '2020-03-18' } }],
  }));

  await harness.fixture.whenStable();

  const host = harness.routeNativeElement!;
  const dates = [...host.querySelectorAll('h2 time')];

  expect(dates.map((date) => date.textContent?.trim())).toEqual(['June 1', 'March 18, 2020']);

  for (const date of dates) {
    const group = host.querySelector(`ul[aria-labelledby="${date.parentElement!.id}"]`);

    expect(group?.querySelector('[data-movement-row]')).not.toBeNull();
    expect(group?.getAttribute('aria-labelledby')).toBe(date.parentElement!.id);
  }
});

it('adds fixed steps after the existing rows and focuses the first added link', async () => {
  const { rows, button, harness } = await setup(`${listPath}?schedule=monthly`);
  const first = rows()[0];

  expect(rows()).toHaveLength(50);
  expect(first.id).toBe(idFor(119));
  expect(first.getAttribute('href')).toBe(`${listPath}/detail?schedule=monthly#${first.id}`);

  button('Show more transactions').click();

  await harness.fixture.whenStable();

  expect(rows()).toHaveLength(100);
  expect(rows()[0]).toBe(first);
  expect(document.activeElement).toBe(rows()[50]);

  button('Show more transactions').click();

  await harness.fixture.whenStable();

  expect(rows()).toHaveLength(120);
  expect(document.activeElement).toBe(rows()[100]);
  expect(button('Show more transactions')).toBeUndefined();
});

it('restores a row beyond two steps from a fragment and from its detail', async () => {
  const target = idFor(0);
  const { rows, harness } = await setup(`${listPath}#${target}`);

  expect(rows()).toHaveLength(120);
  expect(document.activeElement?.id).toBe(target);

  await harness.navigateByUrl(`${listPath}/detail#${target}`);

  expect(rows()).toHaveLength(0);

  await harness.navigateByUrl(`${listPath}#${target}`);

  await harness.fixture.whenStable();

  expect(rows()).toHaveLength(120);
  expect(document.activeElement?.id).toBe(target);
});

it('keeps the expanded rows on a data change and resets on changes to month and category', async () => {
  const { ledger, rows, button, select, harness } = await setup();

  button('Show more transactions').click();

  await harness.fixture.whenStable();

  const last = rows().at(-1);

  ledger.update((current) => ({ ...current, movements: [...current.movements, syntheticMovement(120)] }));

  await harness.fixture.whenStable();

  expect(rows()).toHaveLength(101);
  expect(rows()[0].id).toBe(idFor(120));
  expect(rows().at(-1)).toBe(last);

  await select('month', '2026-06');

  expect(rows()).toHaveLength(50);

  button('Show more transactions').click();

  await harness.fixture.whenStable();

  await select('category', 'Current category');

  expect(rows()).toHaveLength(50);
});

it('shows the requested movement when an active filter would hide it until the filter changes', async () => {
  const { rows, select, harness } = await setup();

  await select('month', '2026-06');

  await harness.navigateByUrl(`${listPath}#${idFor(0)}`);

  await harness.fixture.whenStable();

  expect(rows()).toHaveLength(120);
  expect(document.activeElement?.id).toBe(idFor(0));

  await select('category', 'Current category');

  expect(rows()).toHaveLength(50);
});

it('focuses a newly added older movement when returning to the list URL', async () => {
  const { ledger, rows, button, harness } = await setup(`${listPath}/add/expense`);
  const host = harness.routeNativeElement!;

  for (const [name, value] of [
    ['amount', '1.23'],
    ['date', '2026-04-01'],
  ]) {
    const field = host.querySelector<HTMLInputElement>(`#personal-add-${name}`)!;

    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  button('Save movement').click();

  await harness.fixture.whenStable();

  const saved = ledger().movements.at(-1);
  const back = host.querySelector('a[aria-label="Back to Movements"]');

  expect(saved?.movement.date).toBe('2026-04-01');
  expect(back?.getAttribute('href')).toBe(listPath);

  await harness.navigateByUrl(listPath);

  expect(rows()).toHaveLength(121);
  expect(rows().at(-1)?.id).toBe(saved?.id);
  expect(document.activeElement).toBe(rows().at(-1));
});

it.each([
  [false, 'Your change wasn’t saved. Try again in Personal.'],
  [true, 'We couldn’t confirm your change was saved. Check Personal before trying again.'],
])(
  'reports an interrupted movement save after leaving its editor (write started: %s)',
  async (writeStarted, message) => {
    const operationVersion = signal(0);
    const { fixture, fill, submit, update } = setupManualLedger(Movements, localDate(), [
      FinanceSaveNotice,
      { provide: Session, useValue: { operationVersion } },
    ]);
    const notice = TestBed.inject(FinanceSaveNotice);
    let rejectWrite!: (error: VaultError) => void;
    const write = new Promise<void>((_, reject) => {
      rejectWrite = reject;
    });

    update.mockImplementationOnce((_transform, _authorized, _revision, beforeWrite) => {
      if (writeStarted) {
        beforeWrite?.();
      }

      return write;
    });

    fill('personal-add-account', accountId);
    fill('personal-add-amount', '12.00');
    submit('personal-add-amount');

    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());

    fixture.destroy();
    rejectWrite(new VaultError('stale-operation'));

    await vi.waitFor(() => expect(notice.message()).toBe(message));

    operationVersion.set(1);

    expect(notice.message()).toBe('');
  },
);

it.each(['edit', 'withdrawal'])('reports a confirmed %s that fails after its dialog is destroyed', async (action) => {
  const { fixture, button, dialog, fill, ledger, submit, update } = setupManualLedger(Movements, '2024-01-20', [
    FinanceSaveNotice,
    { provide: Session, useValue: { operationVersion: signal(0) } },
  ]);
  const notice = TestBed.inject(FinanceSaveNotice);
  let reject!: (error: VaultError) => void;
  const save = new Promise<void>((_, fail) => {
    reject = fail;
  });

  update.mockReturnValueOnce(save);

  if (action === 'edit') {
    button('Edit').click();

    await fixture.whenStable();

    fill('personal-edit-amount', '15');
    submit('personal-edit-amount');
  } else {
    ledger.update((value) =>
      postMovement(value, crypto.randomUUID(), {
        kind: 'income',
        date: localDate(),
        accountId,
        amountMinor: '100',
        note: 'Synthetic withdrawal',
      }),
    );

    await fixture.whenStable();

    button('Mark household withdrawal').click();
  }

  await fixture.whenStable();

  button(action === 'edit' ? 'Save changes' : 'Mark household withdrawal', dialog()!).click();

  await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());

  fixture.destroy();
  reject(new VaultError('stale-operation'));

  await vi.waitFor(() => expect(notice.message()).toBe('Your change wasn’t saved. Try again in Personal.'));
});
