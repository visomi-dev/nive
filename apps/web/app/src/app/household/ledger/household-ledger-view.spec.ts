import { TestBed } from '@angular/core/testing';
import { createHouseholdLedger, type HouseholdLedger } from '@nive/household';

import { HouseholdStore } from '../household-store';

import { HouseholdLedgerView } from './household-ledger-view';

it('edits and voids entries from labeled controls and updates the monthly totals', async () => {
  let ledger = createHouseholdLedger('MXN', {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Synthetic owner',
  });
  const save = vi.fn(async (transform: (current: HouseholdLedger) => HouseholdLedger) => {
    ledger = transform(ledger);
    fixture.componentRef.setInput('ledger', ledger);
  });

  TestBed.configureTestingModule({
    imports: [HouseholdLedgerView],
    providers: [
      {
        provide: HouseholdStore,
        useValue: { canWrite: () => true, canRenameOwner: () => true, activeMembers: () => ledger.members, save },
      },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdLedgerView);
  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)!;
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
    button(name).click();

    await render();
  };
  const submit = async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await render();
  };

  fixture.componentRef.setInput('ledger', ledger);

  await render();

  await click('Add expense');

  expect(input('Paid by').value).toBe(ledger.members[0].id);
  input('Amount').value = '4.25';
  input('Description').value = 'Synthetic supplies';

  await submit();

  expect(ledger.expenses[0]).toMatchObject({ amountMinor: '425', description: 'Synthetic supplies' });
  expect(host.querySelector('dd')?.textContent).toContain('4.25');

  await click('Edit');

  expect(input('Description').value).toBe('Synthetic supplies');
  input('Amount').value = '5,50';

  await submit();

  expect(ledger.expenses[0].amountMinor).toBe('550');

  await click('Void');

  await click('Confirm void');

  expect(ledger.expenses[0].voided).toBe(true);
  expect(host.querySelector('dd')?.textContent).toContain('0.00');

  await click('Add contribution');

  expect(input('Contributed by').value).toBe(ledger.members[0].id);
  input('Amount').value = '10';

  await submit();

  expect(ledger.contributions[0]).toMatchObject({ amountMinor: '1000', memberId: ledger.members[0].id });

  await click('Rename yourself');

  input('Your display name').value = 'Synthetic label';

  await submit();

  expect(ledger.members[0].name).toBe('Synthetic label');
  expect(save).toHaveBeenCalledTimes(5);
});
