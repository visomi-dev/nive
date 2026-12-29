import { editMovement } from '@nive/finance';

import { localDate } from '../ledger-view';
import { movementId, setup } from '../manual-ledger.fixture';

import { Movements } from './movements';

it.each([
  ['adds and removes a draft row', true],
  ['leaves a blank draft row', false],
])('omits items when a Personal expense without a breakdown %s', async (_scenario, remove) => {
  const { fixture, button, fill, submit, ledger } = setup(Movements, localDate());

  button('Edit').click();

  await fixture.whenStable();

  button('Add item').click();

  await fixture.whenStable();

  if (remove) {
    button('Remove item').click();
  } else {
    fill('personal-edit-item-0-name', '   ');
    fill('personal-edit-item-0-price', ' ');
    fill('personal-edit-item-0-amount', ' ');
    fill('personal-edit-item-0-quantity', '2');
    fill('personal-edit-item-0-category', 'Synthetic category');
  }

  fill('personal-edit-category', 'Books');
  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(ledger().movements[0].category).toBe('Books');
  expect(ledger().movements[0].movement).not.toHaveProperty('items');
});

it('keeps an explicit empty list when a saved Personal breakdown is removed', async () => {
  const { fixture, host, button, submit, ledger } = setup(Movements, localDate());

  ledger.update((current) =>
    editMovement(current, movementId, { items: [{ name: 'Synthetic book', quantity: '1', amountMinor: '1200' }] }),
  );

  await fixture.whenStable();

  button('Edit').click();

  await fixture.whenStable();

  const row = host.querySelector<HTMLDetailsElement>('app-expense-items-editor details details')!;

  row.open = true;
  row.dispatchEvent(new Event('toggle'));

  await fixture.whenStable();

  button('Remove item').click();

  await fixture.whenStable();

  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(ledger().movements[0].movement).toHaveProperty('items', []);
});
