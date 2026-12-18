import { TestBed } from '@angular/core/testing';
import { createHouseholdLedger, householdLedgerSchema, type HouseholdLedger } from '@nive/household';

import { HouseholdStore } from '../household-store';

import { HouseholdLedgerView } from './household-ledger-view';
import { sharedExpenseDraftSchema } from './shared-expense-draft';

const owner = { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic owner' };
const member = { id: '22222222-2222-4222-8222-222222222222', name: 'Synthetic member' };

function setup(initial = createHouseholdLedger('MXN', owner), currentMember?: string) {
  let ledger = initial;
  const save = vi.fn(async (transform: (current: HouseholdLedger) => HouseholdLedger) => {
    ledger = transform(ledger);
    fixture.componentRef.setInput('ledger', ledger);
  });

  TestBed.configureTestingModule({
    imports: [HouseholdLedgerView],
    providers: [
      {
        provide: HouseholdStore,
        useValue: {
          canWrite: () => true,
          canRenameOwner: () => true,
          activeMembers: () => ledger.members,
          currentMemberId: () => currentMember,
          save,
        },
      },
    ],
  });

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

    await render();
  };

  fixture.componentRef.setInput('ledger', ledger);

  return { fixture, host, button, input, render, click, submit, save, getLedger: () => ledger };
}

it('edits and voids entries from labeled controls and updates the monthly totals', async () => {
  const { fixture, click, getLedger, host, input, render, save, submit } = setup();

  await render();

  fixture.componentInstance.startEntry('expense');

  await render();

  expect(document.activeElement).toBe(input('Date'));

  expect(input('Paid by').value).toBe(owner.id);
  input('Amount').value = '4.25';
  input('Description').value = 'Synthetic supplies';

  await submit();

  expect(getLedger().expenses[0]).toMatchObject({ amountMinor: '425', description: 'Synthetic supplies' });
  expect(host.querySelector('dd')?.textContent).toContain('4.25');

  await click('Edit');

  expect(input('Date').hasAttribute('min')).toBe(false);
  expect(input('Date').hasAttribute('max')).toBe(false);
  expect(input('Description').value).toBe('Synthetic supplies');
  input('Amount').value = '5,50';

  await submit();

  expect(getLedger().expenses[0].amountMinor).toBe('550');

  await click('Void transaction');

  await click('Void transaction');

  expect(getLedger().expenses[0].voided).toBe(true);
  expect(host.querySelector('dd')?.textContent).toContain('0.00');

  fixture.componentInstance.startEntry('contribution');

  await render();

  expect(document.activeElement).toBe(input('Date'));

  expect(input('Contributed by').value).toBe(owner.id);
  input('Amount').value = '10';

  await submit();

  expect(getLedger().contributions[0]).toMatchObject({ amountMinor: '1000', memberId: owner.id });

  await click('Rename yourself');

  input('Display name').value = 'Synthetic label';

  await submit();

  expect(getLedger().members[0].name).toBe('Synthetic label');
  expect(save).toHaveBeenCalledTimes(5);
});

it('edits, pauses and resumes a recurring expense and records it only after review', async () => {
  const { button, click, getLedger, host, input, render, save, submit } = setup();

  await render();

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

  expect(confirmation.textContent).toContain('MXN');
  expect(confirmation.textContent).toContain('20.00');
  expect(confirmation.textContent).toContain('2026-02-08');
  expect(confirmation.textContent).toContain(owner.name);
  expect(save).toHaveBeenCalledTimes(4);

  await submit();

  expect(getLedger().expenses).toMatchObject([
    { payerId: owner.id, amountMinor: '2000', date: '2026-02-08', recurringId: getLedger().recurring?.[0].id },
  ]);

  expect(button('Review expense')).toBeUndefined();

  await click('Edit');

  const date = input('Date');

  expect(date.min).toBe('2026-02-01');
  expect(date.max).toBe('2026-02-28');
  date.value = '2026-03-01';

  expect(date.validity.rangeOverflow).toBe(true);

  await submit();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Choose a date in the original month');
  expect(getLedger().expenses[0].date).toBe('2026-02-08');
});

it('prefills a shared expense for the current member and waits for save', async () => {
  const initial = householdLedgerSchema.parse({ ...createHouseholdLedger('MXN', owner), members: [owner, member] });
  const { fixture, getLedger, input, render, save, submit } = setup(initial, member.id);

  await render();

  fixture.componentInstance.reviewSharedExpense({
    date: '2026-02-07',
    amount: { minor: '3250', currency: 'MXN' },
    note: '',
  });

  await render();

  expect(input('Date').value).toBe('2026-02-07');
  expect(input('Amount').value).toBe('32.50');
  expect(input('Description').value).toBe('Shared expense');
  expect(input('Paid by').value).toBe(member.id);
  expect(save).not.toHaveBeenCalled();

  await submit();

  expect(getLedger().expenses).toMatchObject([
    { date: '2026-02-07', amountMinor: '3250', description: 'Shared expense', payerId: member.id },
  ]);
});

it('rejects a different currency and ignores invalid shared draft data', async () => {
  const { fixture, host, render, save } = setup();

  await render();

  const draft = { date: '2026-02-07', amount: { minor: '2500', currency: 'USD' }, note: 'Synthetic expense' } as const;

  for (const invalid of [
    { ...draft, accountId: owner.id },
    { ...draft, date: '2026-02-30' },
    { ...draft, amount: { minor: '0', currency: 'USD' } },
  ]) {
    expect(sharedExpenseDraftSchema.safeParse(invalid).success).toBe(false);
  }

  fixture.componentInstance.reviewSharedExpense(draft);

  await render();

  expect(host.querySelector('form')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('different currency');
  expect(save).not.toHaveBeenCalled();
});
