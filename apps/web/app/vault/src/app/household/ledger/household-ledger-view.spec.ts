import { signal } from '@angular/core';
import { provideRouter, Router } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';

import { HouseholdStore } from '../household-store';

import { HouseholdLedgerView } from './household-ledger-view';

const owner = { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic owner' };

function setup(initial = createHouseholdLedger('MXN', owner), currentMember?: string) {
  let ledger = initial;
  const backgroundSync = signal(false);
  const saving = signal(false);
  const save = vi.fn(async (transform: (current: HouseholdLedger) => HouseholdLedger) => {
    saving.set(true);

    try {
      await Promise.resolve();

      ledger = transform(ledger);
      fixture.componentRef.setInput('ledger', ledger);
    } finally {
      saving.set(false);
    }
  });

  TestBed.configureTestingModule({
    imports: [HouseholdLedgerView],
    providers: [
      provideRouter([]),
      {
        provide: HouseholdStore,
        useValue: {
          canWrite: () => !backgroundSync() && !saving(),
          canSave: () => !saving(),
          canRenameOwner: () => true,
          activeMembers: () => ledger.members,
          currentMemberId: () => currentMember,
          save,
        },
      },
    ],
  });

  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(HouseholdLedgerView);
  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === name);
  const input = (name: string) => {
    const label = [...host.querySelectorAll('label')].find((item) => item.textContent?.trim() === name);

    return label?.control as HTMLInputElement;
  };
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();

    fixture.detectChanges();
  };
  const click = async (name: string) => {
    button(name)!.click();

    await render();
  };
  const submit = async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const pending = save.mock.results.at(-1);

    if (pending?.type === 'return') {
      await pending.value.catch(() => undefined);
    }

    await render();
  };

  fixture.componentRef.setInput('ledger', ledger);

  const open = async (screen: string, fragment?: string) => {
    fixture.componentRef.setInput('screen', screen);
    fixture.componentRef.setInput('fragment', fragment ?? null);

    await render();
  };

  const sync = async (next: HouseholdLedger) => {
    ledger = next;
    fixture.componentRef.setInput('ledger', next);

    await render();
  };

  return {
    fixture,
    host,
    button,
    input,
    render,
    click,
    submit,
    save,
    navigate,
    open,
    sync,
    backgroundSync,
    getLedger: () => ledger,
  };
}

it.each(['add', 'edit'])('preserves a typed %s expense when sync replaces the ledger', async (screen) => {
  const id = '22222222-2222-4222-8222-222222222222';
  const original = { id, date: '2026-02-01', amountMinor: '900', payerId: owner.id, description: 'Synthetic market' };
  const initial = changeHouseholdLedger(createHouseholdLedger('MXN', owner), { kind: 'add-expense', value: original });
  const { backgroundSync, getLedger, host, input, navigate, open, submit, sync } = setup(initial);

  await open(`expenses/${screen}`, screen === 'edit' ? `expense-${id}` : undefined);

  input('Amount').value = '42.50';
  input('Description').value = 'My draft';
  input('Date').value = '2026-02-15';

  const remote = { ...original, amountMinor: '1000', description: 'Synced market' };

  backgroundSync.set(true);

  await sync(changeHouseholdLedger(initial, { kind: 'edit-expense', value: remote }));

  expect(input('Amount').value).toBe('42.50');
  expect(input('Description').value).toBe('My draft');
  expect(input('Date').value).toBe('2026-02-15');

  await submit();

  expect(getLedger().expenses.find((entry) => entry.id === id)).toMatchObject(remote);

  if (screen === 'edit') {
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t save the change');
    expect(navigate).not.toHaveBeenCalled();
    expect(input('Description').value).toBe('My draft');
  } else {
    expect(getLedger().expenses).toContainEqual(
      expect.objectContaining({ amountMinor: '4250', date: '2026-02-15', description: 'My draft' }),
    );
  }
});

it('edits and voids entries from labeled controls and updates the monthly totals', async () => {
  const { backgroundSync, click, getLedger, host, input, navigate, open, save, submit } = setup();

  backgroundSync.set(true);

  await open('expenses/add');

  expect(document.activeElement).toBe(host.querySelector('h1'));

  expect(input('Paid by').value).toBe(owner.id);
  input('Amount').value = '4.25';
  input('Description').value = 'Synthetic supplies';

  await submit();

  expect(getLedger().expenses[0]).toMatchObject({ amountMinor: '425', description: 'Synthetic supplies' });
  expect(navigate).toHaveBeenCalledWith(['/household/expenses'], { queryParamsHandling: 'preserve', replaceUrl: true });

  await open('');

  expect(host.querySelector('[data-household-spent]')?.textContent).toContain('4.25');

  const fragment = `expense-${getLedger().expenses[0].id}`;

  await open('expenses/detail', fragment);

  expect(host.querySelector('a[href*="/edit"]')?.getAttribute('href')).toBe(`/household/expenses/edit#${fragment}`);

  await open('expenses/edit', fragment);

  expect(input('Date').hasAttribute('min')).toBe(false);
  expect(input('Date').hasAttribute('max')).toBe(false);
  expect(input('Description').value).toBe('Synthetic supplies');
  input('Amount').value = '5,50';

  await submit();

  expect(getLedger().expenses[0].amountMinor).toBe('550');

  await open('expenses/detail', fragment);

  await click('Void transaction');

  await click('Void transaction');

  expect(getLedger().expenses[0].voided).toBe(true);

  await open('');

  expect(host.querySelector('[data-household-spent]')?.textContent?.trim()).toBe('$0');
  expect(host.querySelector('#household-recent-heading + ul')).toBeNull();

  await open('expenses');

  expect(host.textContent).toContain('Voided');

  await open('expenses/contribution');

  expect(document.activeElement).toBe(host.querySelector('h1'));

  expect(input('Contributed by').value).toBe(owner.id);
  input('Amount').value = '10';

  await submit();

  expect(getLedger().contributions[0]).toMatchObject({ amountMinor: '1000', memberId: owner.id });

  await open('expenses/edit', `contribution-${getLedger().contributions[0].id}`);

  input('Amount').value = '11';

  await submit();

  expect(getLedger().contributions[0].amountMinor).toBe('1100');

  await open('settings/profile');

  input('Display name').value = 'Synthetic label';

  await submit();

  expect(getLedger().members[0].name).toBe('Synthetic label');
  expect(save).toHaveBeenCalledTimes(6);
});

it('accepts saving a recurring expense during background sync', async () => {
  const { backgroundSync, button, click, host, input, open, render, save, submit } = setup();

  await open('expenses/recurring');

  await click('Add recurring expense');

  input('Description').value = 'Synthetic internet';
  input('Amount').value = '24.50';
  input('Day of month (1–28)').value = '8';
  backgroundSync.set(true);

  await render();

  expect(button('Save recurring expense')?.disabled).toBe(false);

  await submit();

  expect(save).toHaveBeenCalledOnce();
  expect(host.querySelector('form')).toBeNull();
});

it('keeps Add expense available and accepts its save during background sync', async () => {
  const { backgroundSync, button, getLedger, host, input, open, submit } = setup();

  backgroundSync.set(true);

  await open('');

  const add = host.querySelector('a[href$="/household/expenses/add"]');

  expect(add?.classList.contains('invisible')).toBe(false);

  await open('expenses/add');

  expect(button('Save transaction')?.disabled).toBe(false);
  input('Amount').value = '8.50';
  input('Description').value = 'Synthetic market';

  await submit();

  expect(getLedger().expenses).toMatchObject([{ amountMinor: '850', description: 'Synthetic market' }]);
});

it('saves only once when two expense submits arrive before the queued write completes', async () => {
  const { backgroundSync, getLedger, input, open, save, submit } = setup();

  await open('expenses/add');

  backgroundSync.set(true);
  input('Amount').value = '8.50';
  input('Description').value = 'Synthetic market';

  await Promise.all([submit(), submit()]);

  expect(save).toHaveBeenCalledOnce();
  expect(getLedger().expenses).toHaveLength(1);
});

it('edits, pauses and resumes a recurring expense and records it during background sync only after review', async () => {
  const { backgroundSync, button, click, getLedger, host, input, open, render, save, submit } = setup();

  await open('expenses/recurring');

  const month = input('Month');

  month.value = '2026-02';
  month.dispatchEvent(new Event('change'));

  await click('Add recurring expense');

  input('Description').value = 'Synthetic internet';
  input('Amount').value = '19.50';
  input('Day of month (1–28)').value = '8';

  await submit();

  expect(getLedger().expenses).toEqual([]);
  expect(button('Review expense')).toBeDefined();

  backgroundSync.set(true);

  await render();

  await click('Pause recurring expense');

  expect(button('Review expense')).toBeUndefined();
  expect(host.textContent).toContain('Paused');

  await click('Edit');

  expect(input('Description').value).toBe('Synthetic internet');
  input('Amount').value = '20';

  await submit();

  await click('Resume recurring expense');

  await click('Review expense');

  const confirmation = host.querySelector('form')!;

  expect(confirmation.textContent).toContain('$20.00');
  expect(confirmation.textContent).toContain('20.00');
  expect(confirmation.textContent).toContain('2026-02-08');
  expect(confirmation.textContent).toContain(owner.name);
  expect(save).toHaveBeenCalledTimes(4);
  expect(button('Record expense')?.disabled).toBe(false);

  await submit();

  expect(getLedger().expenses).toMatchObject([
    { payerId: owner.id, amountMinor: '2000', date: '2026-02-08', recurringId: getLedger().recurring?.[0].id },
  ]);

  expect(button('Review expense')).toBeUndefined();

  await open('expenses/edit', `expense-${getLedger().expenses[0].id}`);

  const date = input('Date');

  expect(date.min).toBe('2026-02-01');
  expect(date.max).toBe('2026-02-28');
  date.value = '2026-03-01';

  expect(date.validity.rangeOverflow).toBe(true);

  await submit();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Choose a date in the original month');
  expect(getLedger().expenses[0].date).toBe('2026-02-08');
});

it('shows the three newest active expenses while keeping voided entries in the monthly list', async () => {
  let ledger = createHouseholdLedger('MXN', owner);

  for (const day of ['04', '02', '05', '03', '01']) {
    const id = `11111111-1111-4111-8111-1111111111${day}`;

    ledger = changeHouseholdLedger(ledger, {
      kind: 'add-expense',
      value: { id, date: `2026-12-${day}`, description: `Expense ${day}`, payerId: owner.id, amountMinor: '10000' },
    });

    if (day === '05') {
      ledger = changeHouseholdLedger(ledger, { kind: 'void-expense', id });
    }
  }

  const { fixture, host, open } = setup(ledger);

  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  expect(
    [...host.querySelectorAll('section[aria-labelledby="household-recent-heading"] li')].map((row) =>
      row.querySelector('strong')?.textContent?.trim(),
    ),
  ).toEqual(['Expense 04', 'Expense 03', 'Expense 02']);

  expect(host.querySelector('[data-household-spent]')?.textContent?.trim()).toBe('$400');

  await open('expenses');

  expect(host.querySelectorAll('li')).toHaveLength(5);
  expect(host.querySelector('li')?.textContent).toContain('Voided');
});
